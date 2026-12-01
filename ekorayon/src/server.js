require('dotenv').config();
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const ExcelJS = require('exceljs');
const multer = require('multer');
const QRCode = require('qrcode');
const { pool, query } = require('./db');
const app = express();
// Railway terminates HTTPS at its reverse proxy. Trust the single proxy hop.
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', __dirname + '/../views');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(__dirname + '/../public'));
app.use(session({
  store: new PgStore({ pool, tableName: 'session', createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || 'development-only-change-me',
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 8 * 60 * 60 * 1000 }
}));
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false, message: 'Слишком много попыток. Попробуйте позже.' });
const assistantLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false, message: { error: 'Слишком много вопросов подряд. Попробуйте позже.' } });
const rosterUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } });

app.use(async (req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.message = req.query.message || '';
  res.locals.error = req.query.error || '';
  res.locals.path = req.path;
  res.locals.lang = req.session.lang || 'ru';
  res.locals.turnstileSiteKey = process.env.TURNSTILE_SITE_KEY || ''; 
  res.locals.t = (ru, by) => res.locals.lang === 'by' ? by : ru;
  if (req.session.user) {
    try {
      const account = await query('SELECT u.id,u.name,u.email,u.role,u.school_id,u.class_id,s.name school_name FROM users u LEFT JOIN schools s ON s.id=u.school_id WHERE u.id=$1 AND u.active=true',[req.session.user.id]);
      if (!account.rowCount) {
        req.session.user = null;
        res.locals.user = null;
        req.session.destroy(()=>{});
        res.locals.unread = 0;
        return next();
      }
      req.session.user = account.rows[0];
      res.locals.user = req.session.user;
      const n = await query('SELECT COUNT(*)::int AS count FROM notifications WHERE (user_id=$1 OR (user_id IS NULL AND school_id=$2)) AND read_at IS NULL', [req.session.user.id, req.session.user.school_id]);
      res.locals.unread = n.rows[0].count;
    } catch { res.locals.unread = 0; }
  } else res.locals.unread = 0;
  next();
});
function requireAuth(req,res,next){ if(!req.session.user) return res.redirect('/login'); next(); }
function requireAdmin(req,res,next){ if(!req.session.user || !['admin','staff'].includes(req.session.user.role)) return res.status(403).render('error',{title:'Нет доступа',message:'Этот раздел доступен только администрации.'}); next(); }
function requireMainAdmin(req,res,next){ if(!req.session.user || req.session.user.role!=='admin') return res.status(403).render('error',{title:'Нет доступа',message:'Требуются права главного администратора.'}); next(); }
function requireSchool(req,res,next){ if(!req.session.user){req.session.returnTo=req.originalUrl;return res.redirect('/login');} if(req.session.user.role!=='school')return res.status(403).render('error',{title:'Нет доступа',message:'Раздел доступен только школьному кабинету.'}); next(); }
function requireDeputy(req,res,next){if(!req.session.user||req.session.user.role!=='deputy'||!req.session.user.school_id)return res.status(403).render('error',{title:'Нет доступа',message:'Раздел доступен завучу своей школы.'});next();}
function requireTeacher(req,res,next){if(!req.session.user||req.session.user.role!=='teacher'||!req.session.user.school_id||!req.session.user.class_id)return res.status(403).render('error',{title:'Нет доступа',message:'Раздел доступен только подтверждённому учителю.'});next();}
function redirectMsg(res,path,message){ res.redirect(path + (path.includes('?')?'&':'?') + 'message=' + encodeURIComponent(message)); }
async function audit(user, action, entity=null, entityId=null, details={}) { try { await query('INSERT INTO audit_log(actor_id,action,entity,entity_id,details) VALUES($1,$2,$3,$4,$5)',[user?.id||null,action,entity,entityId,JSON.stringify(details)]); } catch(e){ console.error('audit:',e.message); } }
async function notify({userId=null,schoolId=null,title,body}) { await query('INSERT INTO notifications(user_id,school_id,title,body) VALUES($1,$2,$3,$4)',[userId,schoolId,title,body]); }
async function deleteCollectionEntry(entryId,schoolScope=null,classScope=null){
 const client=await pool.connect();
 let schoolId=null;
 try{
  await client.query('BEGIN');
  const found=await client.query(`SELECT id,school_id FROM collection_entries WHERE id=$1 AND ($2::bigint IS NULL OR school_id=$2) AND ($3::bigint IS NULL OR class_id=$3) FOR UPDATE`,[entryId,schoolScope,classScope]);
  if(!found.rowCount){await client.query('ROLLBACK');return null;}
  schoolId=found.rows[0].school_id;
  // Связанные баллы удаляем явно; история и грамота удаляются каскадно по FK.
  await client.query('DELETE FROM point_ledger WHERE entry_id=$1',[entryId]);
  const removed=await client.query('DELETE FROM collection_entries WHERE id=$1 RETURNING id',[entryId]);
  if(!removed.rowCount)throw new Error('Запись сбора не была удалена.');
  await client.query('COMMIT');
 }catch(error){
  try{await client.query('ROLLBACK');}catch(rollbackError){console.error('Откат удаления сбора:',rollbackError.message);}
  throw error;
 }finally{client.release();}
 // Пересчёт достижений не должен отменять уже выполненное удаление.
 try{
  const metrics=await query(`SELECT
   (SELECT COALESCE(SUM(quantity),0) FROM collection_entries WHERE school_id=$1 AND status='approved' AND material_code IN ('paper','plastic')) kg,
   (SELECT COALESCE(SUM(points),0) FROM point_ledger WHERE school_id=$1) points,
   ((SELECT COUNT(*) FROM mission_submissions WHERE school_id=$1 AND status='approved')+(SELECT COUNT(*) FROM expedition_submissions WHERE school_id=$1 AND status='approved')) missions`,[schoolId]);
  const m=metrics.rows[0];
  await query(`DELETE FROM school_achievements sa USING eco_achievements a WHERE sa.achievement_id=a.id AND sa.school_id=$1 AND (a.threshold_kg>$2 OR a.threshold_points>$3 OR a.threshold_missions>$4)`,[schoolId,m.kg,m.points,m.missions]);
 }catch(error){console.error('Пересчёт достижений после удаления сбора:',error.message);}
 return {schoolId};
}
async function awardEligibleAchievements(schoolId){
 const metrics=await query(`SELECT
  (SELECT COALESCE(SUM(quantity),0) FROM collection_entries WHERE school_id=$1 AND status='approved' AND material_code IN ('paper','plastic')) kg,
  (SELECT COALESCE(SUM(points),0) FROM point_ledger WHERE school_id=$1) points,
  ((SELECT COUNT(*) FROM mission_submissions WHERE school_id=$1 AND status='approved')+(SELECT COUNT(*) FROM expedition_submissions WHERE school_id=$1 AND status='approved')) missions`,[schoolId]);
 const v=metrics.rows[0];
 const gained=await query(`INSERT INTO school_achievements(school_id,achievement_id)
  SELECT $1,id FROM eco_achievements
  WHERE threshold_kg<=$2 AND threshold_points<=$3 AND threshold_missions<=$4
  ON CONFLICT(school_id,achievement_id) DO NOTHING RETURNING achievement_id`,[schoolId,v.kg,v.points,v.missions]);
 if(gained.rowCount){
  const names=await query('SELECT title_ru FROM eco_achievements WHERE id=ANY($1::bigint[])',[gained.rows.map(x=>x.achievement_id)]);
  await notify({schoolId,title:'Новое экологическое достижение!',body:'Школа получила награду: '+names.rows.map(x=>x.title_ru).join(', ')});
 }
}
const SCHOOL_AVATARS=[
 {code:'sprout',name:'Росток',nameBy:'Парастак',icon:'🌱',points:0},
 {code:'fox',name:'Эко-лис',nameBy:'Эка-ліс',icon:'🦊',points:25},
 {code:'owl',name:'Мудрая сова',nameBy:'Мудрая сава',icon:'🦉',points:75},
 {code:'wolf',name:'Лесной волк',nameBy:'Лясны воўк',icon:'🐺',points:150},
 {code:'dragon',name:'Зелёный дракон',nameBy:'Зялёны цмок',icon:'🐉',points:300},
 {code:'phoenix',name:'Феникс природы',nameBy:'Фенікс прыроды',icon:'🔥',points:500}
];
async function verifyCaptcha(req){
  if(process.env.TURNSTILE_SECRET_KEY){
    const token=req.body['cf-turnstile-response'];
    if(!token) return false;
    const form=new URLSearchParams({secret:process.env.TURNSTILE_SECRET_KEY,response:token});
    try{const response=await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:form});const result=await response.json();return result.success===true;}catch{return false;}
  }
  return String(req.body.answer)===String(req.session.captchaAnswer);
}
function monthStart(value){ const d=value?new Date(value+'T00:00:00'):new Date(); return new Date(d.getFullYear(),d.getMonth(),1).toISOString().slice(0,10); }

function ecoBotAnswer(question){
 const original=String(question||'').trim();
 const q=original.toLowerCase().replace(/ё/g,'е').replace(/[^а-яa-z0-9 ]/gi,' ');
 const words=q.split(/\s+/).filter(Boolean);
 const has=(...terms)=>terms.some(term=>q.includes(term));
 const choose=(items)=>items[Math.abs([...q].reduce((n,c)=>n+c.charCodeAt(0),0))%items.length];
 if(has('привет','здравствуй','добрый день','доброе утро','добрый вечер','салам')) return choose([
  'Привет! 🌱 Рад помочь. Можем разобраться с сортировкой, придумать экоакцию или обсудить экологическую проблему. Что хочешь узнать?',
  'Здравствуй! Я ЭКОБОТ ЭкоШколы Ошмяны. Напиши вопрос своими словами — постараюсь подсказать!',
  'Привет-привет! ♻️ Какую экологическую задачу решаем сегодня?'
 ]);
 if(has('кто ты','что ты умеешь','помощник','эко-бот','экобот')) return 'Я ЭКОБОТ 🌱 — бесплатный помощник платформы ЭкоШколы Ошмяны. Подсказываю по сортировке отходов, школьным экоакциям, заданиям и работе сайта. Я использую встроенную базу знаний, поэтому не вижу личные данные, текущие баллы и закрытую статистику.';
 if(has('макулатур','бумаг','картон','тетрад')) return '📚 **Бумага и макулатура**\n\n1. Отложи чистую и сухую бумагу и картон.\n2. Удали пластиковые файлы, обложки и скрепки, если этого требуют правила пункта приёма.\n3. Не смешивай бумагу с пищевыми отходами.\n4. Передай собранное организаторам или в пункт приёма.\n\nМокрая, жирная и сильно загрязнённая бумага обычно не подходит. Уточни местные правила.';
 if(has('пластик','пэт','упаковк','пакет')) return '♻️ **Пластик и упаковка**\n\n- Проверь маркировку и список принимаемых материалов на контейнере.\n- Опорожни упаковку от содержимого.\n- При необходимости ополосни её и дай стечь воде.\n- Не смешивай разные виды пластика, если местные правила требуют разделения.\n\nНе вся пластиковая упаковка перерабатывается: ориентируйся на правила своего пункта приёма.';
 if(has('сортиров','разделять','раздельн','контейнер')) return '♻️ **С чего начать сортировку**\n\nВ ЭкоШколе Ошмяны учитываются две категории: бумага (в том числе картон) и пластик.\n\n1. Бумагу и картон держи сухими и отдельно от пищевых загрязнений.\n2. Пластиковую упаковку опустоши и подготовь по правилам местного пункта приёма.\n3. Не сдавай материалы, которые не принимает организатор сбора.\n\nХорошая сортировка начинается с чистоты и правильной подготовки вторсырья.';
 if(has('акци','мероприят','мероприяти','проект','школ','класс','команд')) return choose([
  '🌳 **Идея школьной экоакции: «Неделя без лишней бумаги»**\n\n- В первый день расскажите, как экономить бумагу.\n- Затем используйте обе стороны листа для черновиков.\n- Организуйте сбор чистой макулатуры.\n- В конце подведите итоги и поблагодарите участников.\n\nСогласуйте план с учителем и заранее уточните, куда передадите макулатуру.',
  '🌱 **Идея: экологический патруль**\n\nНебольшие команды изучают, правильно ли подписаны контейнеры в школе, готовят понятные памятки и предлагают улучшения администрации. Не трогайте мусор руками и не открывайте неизвестные ёмкости. Итогом может стать карта школьных точек раздельного сбора.',
  '🏫 **Идея: эко-квиз между классами**\n\nПодготовьте 10–15 вопросов о переработке, проведите короткую игру на перемене и добавьте практический раунд: определить, к какой фракции относится чистая упаковка. Проверяйте ответы по местным правилам приёма.'
 ]);
 if(has('балл','рейтинг','место','начисл','очки')) return '🏆 **Баллы и рейтинг ЭкоШколы Ошмяны**\n\nБаллы зависят от утверждённых администрацией тарифов и подтверждённых результатов. Я не подключён к базе начислений, поэтому не могу увидеть точный баланс или место школы. Открой раздел «Рейтинг» либо уточни у заместителя директора. Если хочешь, могу объяснить, как обычно устроена система начисления баллов.';
 if(has('задани','мисси','экозадан','выполнить')) return '🎯 **Как выполнить эко-задание**\n\n1. Открой раздел «Новости» или обратись к учителю за актуальными школьными инициативами.\n2. Выбери доступное задание и прочитай условия.\n3. Выполни его безопасным способом; если нужно работать с отходами или оборудованием, попроси взрослого помочь.\n4. Отправь результат и подтверждение так, как указано на странице задания.\n\nПосле отправки дождись проверки, если она предусмотрена.';
 if(has('спасибо','благодар')) return choose(['Пожалуйста! 🌿 Здорово, что интересуешься экологией.','Рад, что пригодилось! Пусть полезных экоидей становится больше. ♻️','Всегда пожалуйста! Если появится новый вопрос, попробуем разобраться.']);
 if(has('факт','интересн')) return choose([
  '✨ Экофакт: алюминий можно перерабатывать многократно, а производство из вторичного сырья обычно требует намного меньше энергии, чем из руды.',
  '🌳 Экофакт: бумажные волокна постепенно укорачиваются при переработке, поэтому бумагу нельзя бесконечно перерабатывать без добавления нового волокна.',
  '♻️ Экофакт: самый экологичный предмет часто тот, который не пришлось покупать заново — повторное использование помогает сократить количество отходов.'
 ]);
 const topic=words.filter(w=>w.length>3).slice(0,5).join(', ');
 return 'Спасибо за вопрос: «'+original.slice(0,180)+'». 🌿\n\nВ моей бесплатной базе пока нет отдельной инструкции именно по этой теме'+(topic?' (ключевые слова: '+topic+')':'')+'. Я могу подсказать по сбору бумаги, картона и пластика, экологическим инициативам школы, профессиям будущего и работе платформы ЭкоШколы Ошмяны. Базу знаний можно расширить под новые вопросы.';
}
app.get('/assistant',(req,res)=>res.render('assistant',{title:req.session.lang==='by'?'Эка-памочнік':'Эко-помощник',assistantEnabled:true}));
app.post('/api/assistant',assistantLimiter,(req,res)=>{
 const raw=Array.isArray(req.body.messages)?req.body.messages:[];
 const last=raw.slice(-12).reverse().find(m=>m&&m.role==='user'&&typeof m.content==='string');
 if(!last||last.content.trim().length<2)return res.status(400).json({error:'Напишите вопрос, чтобы начать беседу.'});
 res.json({answer:ecoBotAnswer(last.content.slice(0,2500))});
});

app.get('/health',(req,res)=>res.json({ok:true,service:'ЭкоШкола Ошмяны'}));
app.get('/language/:lang',(req,res)=>{ if(['ru','by'].includes(req.params.lang)) req.session.lang=req.params.lang; res.redirect('back'); });
/* Старые публичные разделы перенаправляются в актуальные вкладки. Административные маршруты не затрагиваются. */
app.use((req,res,next)=>{
 if(req.method!=='GET')return next();
 const legacy={
  '/admin/missions':'/admin','/admin/expeditions':'/admin','/admin/eco-services':'/admin',
  '/admin/eco-points':'/admin','/admin/eco-events':'/admin',
  '/mission-earth':'/live','/eco-world':'/live','/pulse':'/live','/impact':'/live',
  '/world':'/live','/battles':'/ratings','/seasons':'/ratings','/hall-of-fame':'/ratings',
  '/achievements':'/ratings','/expeditions':'/live','/missions':'/live',
  '/eco-map':'/resident-help','/eco-calculator':'/resident-help','/sorting-guide':'/resident-help',
  '/eco-calendar':'/news-list','/calendar':'/news-list','/about':'/rules','/contacts':'/feedback'
 };
 if(legacy[req.path])return res.redirect(301,legacy[req.path]);
 if(/^\/schools\/\d+$/.test(req.path))return res.redirect(301,'/class-passports');
 if(req.method!=='GET'&&(
  /^\/(missions|expeditions)\//.test(req.path)||
  /^\/admin\/(missions|expeditions|eco-services|eco-points|eco-events)(\/|$)/.test(req.path)
 ))return res.sendStatus(404);
 next();
});

app.get('/', async (req,res,next)=>{
 try {
  const [totals,classes,news] = await Promise.all([
   query(`SELECT COALESCE(SUM(e.quantity),0)::numeric(14,2) total
    FROM collection_entries e JOIN schools s ON s.id=e.school_id
    WHERE e.status='approved' AND s.status='active'`),
   query(`SELECT COUNT(*)::int count FROM classes c JOIN schools s ON s.id=c.school_id
    WHERE c.active=true AND s.status='active'
     AND c.name ~ '^(5|6|7|8|9|10|11)([^0-9]|$)'`),
   query(`SELECT n.*,s.name school_name FROM news n
    LEFT JOIN schools s ON s.id=n.school_id
    WHERE n.status='published' ORDER BY n.created_at DESC LIMIT 4`)
  ]);
  res.render('home',{title:'ЭкоШкола Ошмяны',total:totals.rows[0].total,classCount:classes.rows[0].count,news:news.rows});
 } catch(e){next(e)}
});
app.get('/mission-earth',async(req,res,next)=>{try{
 const [totals,schools,classes,missions,leaders]=await Promise.all([
  query(`SELECT COALESCE(SUM(e.quantity),0)::numeric(14,2) total FROM collection_entries e JOIN schools s ON s.id=e.school_id WHERE e.status='approved' AND s.status='active'`),
  query("SELECT COUNT(*)::int count FROM schools WHERE status='active'"),
  query("SELECT COUNT(*)::int count FROM classes WHERE active=true AND school_id IN (SELECT id FROM schools WHERE status='active')"),
  query("SELECT COUNT(*)::int count FROM mission_submissions m JOIN schools s ON s.id=m.school_id WHERE m.status='approved' AND s.status='active'"),
  query(`SELECT s.id,s.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) total FROM schools s LEFT JOIN collection_entries e ON e.school_id=s.id AND e.status='approved' WHERE s.status='active' GROUP BY s.id ORDER BY total DESC LIMIT 5`)
 ]);
 const total=Number(totals.rows[0].total)||0;
 const milestones=[100,250,500,1000,2500,5000];
 const nextMilestone=milestones.find(x=>total<x)||Math.ceil((total+1)/5000)*5000;
 const previous=milestones.filter(x=>x<nextMilestone).slice(-1)[0]||0;
 const progress=Math.max(0,Math.min(100,Math.round((total-previous)/(nextMilestone-previous)*100)));
 const maxLeader=Math.max(0,...leaders.rows.map(x=>Number(x.total)||0));
 res.render('mission-earth',{title:'Миссия «Земля»',total,schoolCount:schools.rows[0].count,classCount:classes.rows[0].count,missionCount:missions.rows[0].count,leaders:leaders.rows,maxLeader,nextMilestone,progress,milestones});
 }catch(e){next(e)}});
app.get('/future-professions',(req,res)=>res.render('future-professions',{title:'Профессии будущего'}));
app.get('/about',(req,res)=>res.redirect('/rules'));
app.get('/rules',(req,res)=>{
 const by=req.session.lang==='by';
 const sections=by?[
  {heading:'Хто ўдзельнічае',text:'Платформа створана для ГУА «Сярэдняя школа № 3 г. Ашмяны». У школьным жыцці праекта ўдзельнічаюць вучні 5–11 класаў, настаўнікі і адміністрацыя школы.'},
  {heading:'Ролі і доступ',text:'Настаўнік працуе толькі са сваім класам. Заяўкі настаўнікаў правярае намеснік дырэктара. Намеснік дырэктара кантралюе працу школы, а галоўны адміністратар адказвае за агульныя налады платформы.'},
  {heading:'Улік другаснай сыравіны',text:'У сістэме ўлічваюцца папера і кардон, а таксама пластык. Настаўнік уносіць фактычную вагу збору ў кілаграмах і пазначае, ці здаваў увесь клас або асобны вучань.'},
  {heading:'Праверка вынікаў',text:'Адпраўлены запіс чакае праверкі намеснікам дырэктара. У агульную статыстыку і рэйтынг трапляюць толькі пацверджаныя вынікі. Пры вяртанні на выпраўленне трэба ўлічыць каментарый і адправіць запіс паўторна.'},
  {heading:'Рэйтынг і балы',text:'Класы 5–11 параўноўваюцца па пацверджанай масе сабранай другаснай сыравіны і асобна па балах. Дадатковыя балы налічваюцца паводле дзейных правілаў; новыя тарыфы не змяняюць ранейшыя налічэнні.'},
  {heading:'Прызы і граматы',text:'У раздзеле «Прызы» паказаны даступныя ўзнагароды і іх кошт у балах. Заяўкі на ўзнагароды разглядае адміністрацыя. Пасля пацвярджэння збору можна атрымаць грамату, калі такая функцыя даступная ў кабінеце.'},
  {heading:'Сумленнасць і бяспека',text:'Уносіце толькі рэальныя вынікі, не дублюйце адзін і той жа збор і не завышайце вагу. Не дакранайцеся да невядомых або небяспечных адходаў. Усе дзеянні са зборам і ўзважваннем выконвайце з дапамогай адказнага дарослага.'}
 ]:[
  {heading:'Кто участвует',text:'Платформа создана для ГУО «Средняя школа № 3 г. Ошмяны». В школьной работе проекта участвуют ученики 5–11 классов, учителя и администрация школы.'},
  {heading:'Роли и доступ',text:'Каждый класс закрепляется за одним учителем, который управляет только своим классом. Учитель подаёт заявку самостоятельно; её проверяет заместитель директора. Учётные записи главного администратора и заместителя директора создаёт только главный администратор.'},
  {heading:'Учёт вторсырья',text:'В системе учитываются бумага и картон, а также пластик. Учитель добавляет учеников вручную или загружает список по шаблону Excel, затем вносит фактический вес сбора в килограммах и указывает, сдал весь класс или отдельный ученик.'},
  {heading:'Проверка результатов',text:'Отправленная запись ожидает проверки заместителем директора. В общую статистику и рейтинг попадают только подтверждённые результаты. Если запись возвращена на исправление, нужно учесть комментарий и отправить её повторно.'},
  {heading:'Рейтинг и баллы',text:'Классы 5–11 сравниваются по подтверждённой массе собранного вторсырья и отдельно по баллам. Дополнительные баллы начисляются по действующим правилам; новые тарифы не изменяют прежние начисления.'},
  {heading:'Призы и грамоты',text:'В разделе «Призы» показаны доступные награды и их стоимость в баллах. Заявки на награды рассматривает администрация. После подтверждения сбора можно получить грамоту, если эта функция доступна в кабинете.'},
  {heading:'Честность и безопасность',text:'Вносите только реальные результаты, не дублируйте один и тот же сбор и не завышайте вес. Не трогайте неизвестные или опасные отходы. Все действия со сбором и взвешиванием выполняйте с помощью ответственного взрослого.'}
 ];
 res.render('page',{title:by?'Правілы ўдзелу':'Правила участия',body:by?'Правілы працы платформы адной школы і ўдзелу вучняў 5–11 класаў.':'Правила работы платформы одной школы и участия учеников 5–11 классов.',sections});
});
app.get('/help-info',(req,res)=>{
 const by=req.session.lang==='by';
 const sections=by?[
  {heading:'Што збіраем',text:'У праекце школы ўлічваюць два віды другаснай сыравіны: паперу і кардон, а таксама пластык. Перад зборам удакладніце ў настаўніка, якія менавіта матэрыялы прымаюцца.'},
  {heading:'Падрыхтоўка паперы і кардону',text:'Папера павінна быць сухой і чыстай. Кардон можна скласці, каб ён займаў менш месца. Мокрую, тлустую або моцна забруджаную паперу не кладзіце да макулатуры.'},
  {heading:'Падрыхтоўка пластыку',text:'Апаражніце ўпакоўку і праверце мясцовыя патрабаванні да маркіроўкі. Калі неабходна, апаласніце яе і дайце высахнуць. Не здавайце невядомыя або забруджаныя прадметы.'},
  {heading:'Як фіксуецца вынік',text:'Настаўнік уносіць колькасць у кілаграмах і пазначае ўдзельніка: увесь клас або асобнага вучня. Пасля адпраўкі запіс правярае намеснік дырэктара. У статыстыцы адлюстроўваюцца пацверджаныя вынікі.'},
  {heading:'Дзе паглядзець вынікі',text:'У раздзеле «Лайв» паказваюцца агульныя пацверджаныя вынікі школы, у «Класах школы» — звесткі пра класы, а ў «Рэйтынгу» — параўнанне класаў па кілаграмах і балах.'},
  {heading:'Бяспека',text:'Не разбірайце тэхніку, не чапайце батарэйкі, невядомыя вадкасці, вострыя або пашкоджаныя прадметы. Калі знайшлі нешта падазронае, паведаміце настаўніку або іншаму даросламу.'}
 ]:[
  {heading:'Что собираем',text:'В проекте школы учитываются два вида вторсырья: бумага и картон, а также пластик. Перед сбором уточните у учителя, какие именно материалы принимаются.'},
  {heading:'Подготовка бумаги и картона',text:'Бумага должна быть сухой и чистой. Картон можно сложить, чтобы он занимал меньше места. Мокрую, жирную или сильно загрязнённую бумагу не кладите к макулатуре.'},
  {heading:'Подготовка пластика',text:'Опустошите упаковку и проверьте местные требования к маркировке. Если необходимо, ополосните её и дайте высохнуть. Не сдавайте неизвестные или загрязнённые предметы.'},
  {heading:'Как фиксируется результат',text:'Учитель вносит количество в килограммах и отмечает участника: весь класс или отдельного ученика. После отправки запись проверяет заместитель директора. В статистике отображаются подтверждённые результаты.'},
  {heading:'Где посмотреть результаты',text:'В разделе «Лайв» показываются общие подтверждённые результаты школы, в «Классах школы» — сведения о классах, а в «Рейтинге» — сравнение классов по килограммам и баллам.'},
  {heading:'Безопасность',text:'Не разбирайте технику, не трогайте батарейки, неизвестные жидкости, острые или повреждённые предметы. Если нашли что-то подозрительное, сообщите учителю или другому взрослому.'}
 ];
 res.render('page',{title:by?'Карысная інфармацыя':'Полезная информация',body:by?'Практычная інфармацыя для вучняў і настаўнікаў ГУА «Сярэдняя школа № 3 г. Ашмяны».':'Практическая информация для учеников и учителей ГУО «Средняя школа № 3 г. Ошмяны».',sections});
});
app.get('/calendar',(req,res)=>res.redirect('/news-list'));
app.get('/contacts',(req,res)=>res.redirect('/feedback'));
app.get('/eco-world',async(req,res,next)=>{try{
 const [totals,schools,achievements]=await Promise.all([
  query(`SELECT
   (SELECT COALESCE(SUM(quantity),0)::numeric(14,2) FROM collection_entries WHERE status='approved') kg,
   (SELECT COUNT(*)::int FROM schools WHERE status='active') schools,
   (SELECT COALESCE(SUM(points),0)::numeric(14,2) FROM point_ledger) points,
   (SELECT COUNT(*)::int FROM school_achievements) badges`),
  query(`SELECT s.id,s.name,s.locality,s.address,
   (SELECT COALESCE(SUM(e.quantity),0)::numeric(14,2) FROM collection_entries e WHERE e.school_id=s.id AND e.status='approved') kg,
   (SELECT COALESCE(SUM(l.points),0)::numeric(14,2) FROM point_ledger l WHERE l.school_id=s.id) points
   FROM schools s WHERE s.status='active' ORDER BY kg DESC,s.name LIMIT 30`),
  query(`SELECT a.id,a.icon,a.title_ru,a.title_by,a.description_ru,a.description_by,COUNT(sa.id)::int earned_count
   FROM eco_achievements a LEFT JOIN school_achievements sa ON sa.achievement_id=a.id
   GROUP BY a.id ORDER BY a.threshold_kg,a.id`)
 ]);
 let myStats=null;
 if(req.session.user?.role==='school'){
  const r=await query(`SELECT s.name school_name,
   (SELECT COALESCE(SUM(points),0)::numeric(14,2) FROM point_ledger WHERE school_id=s.id) points,
   (SELECT COALESCE(SUM(quantity),0)::numeric(14,2) FROM collection_entries WHERE school_id=s.id AND status='approved') kg,
   (SELECT COUNT(*)::int FROM school_achievements WHERE school_id=s.id) badges,
   (SELECT COUNT(*)::int+1 FROM schools x WHERE x.status='active' AND
    (SELECT COALESCE(SUM(points),0) FROM point_ledger WHERE school_id=x.id)>
    (SELECT COALESCE(SUM(points),0) FROM point_ledger WHERE school_id=s.id)) rank
   FROM schools s WHERE s.id=$1 AND s.status='active'`,[req.session.user.school_id]);
  myStats=r.rows[0]||null;
 }
 res.render('eco-world',{title:'ЭКОМИР — твоя экологическая вселенная',totals:totals.rows[0],schools:schools.rows,achievements:achievements.rows,myStats});
 }catch(e){next(e)}});
app.get('/schools',(req,res)=>res.redirect('/class-passports'));
app.get('/schools/:id',async(req,res,next)=>{try{const s=await query('SELECT * FROM schools WHERE id=$1 AND status=\'active\'',[req.params.id]);if(!s.rowCount)return res.status(404).render('error',{title:'Не найдено',message:'Школа не найдена.'});const [stats,classes,news]=await Promise.all([query(`SELECT m.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) total FROM materials m LEFT JOIN collection_entries e ON e.material_code=m.code AND e.school_id=$1 AND e.status='approved' WHERE m.enabled=true GROUP BY m.code,m.name ORDER BY m.name`,[req.params.id]),query('SELECT * FROM classes WHERE school_id=$1 AND active=true ORDER BY name',[req.params.id]),query('SELECT * FROM news WHERE school_id=$1 AND status=\'published\' ORDER BY created_at DESC LIMIT 10',[req.params.id])]);res.render('school-detail',{title:s.rows[0].name,school:s.rows[0],stats:stats.rows,classes:classes.rows,news:news.rows});}catch(e){next(e)}});
app.get('/prizes',async(req,res,next)=>{try{const r=await query('SELECT id,title,description,points_cost FROM eco_rewards WHERE active=true ORDER BY points_cost,title');res.render('prizes',{title:'Призы',rewards:r.rows});}catch(e){next(e)}});
app.get('/ratings',async(req,res,next)=>{try{
 const [classes,materials,monthly,yearly]=await Promise.all([
  query(`SELECT c.id,c.name class_name,
   COALESCE(SUM(e.quantity) FILTER (WHERE e.status='approved' AND e.material_code IN ('paper','plastic')),0)::numeric(14,2) total,
   COALESCE((SELECT SUM(l.points) FROM point_ledger l JOIN collection_entries pe ON pe.id=l.entry_id WHERE pe.class_id=c.id AND pe.status='approved'),0)::numeric(14,2) points
   FROM classes c JOIN schools s ON s.id=c.school_id
   LEFT JOIN collection_entries e ON e.class_id=c.id
   WHERE c.active=true AND s.status='active' AND c.name ~ '^(5|6|7|8|9|10|11)([^0-9]|$)'
   GROUP BY c.id ORDER BY total DESC,points DESC,c.name`),
  query(`SELECT m.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) total FROM materials m
   LEFT JOIN collection_entries e ON e.material_code=m.code AND e.status='approved'
   WHERE m.enabled=true GROUP BY m.code,m.name ORDER BY total DESC`),
  query(`SELECT c.id,c.name class_name,
   COALESCE(SUM(e.quantity) FILTER (WHERE e.status='approved' AND e.material_code IN ('paper','plastic')),0)::numeric(14,2) total,
   COALESCE((SELECT SUM(l.points) FROM point_ledger l JOIN collection_entries pe ON pe.id=l.entry_id WHERE pe.class_id=c.id AND pe.status='approved' AND date_trunc('month',pe.period_month)=date_trunc('month',CURRENT_DATE)),0)::numeric(14,2) points
   FROM classes c JOIN schools s ON s.id=c.school_id LEFT JOIN collection_entries e ON e.class_id=c.id AND date_trunc('month',e.period_month)=date_trunc('month',CURRENT_DATE)
   WHERE c.active=true AND s.status='active' AND c.name ~ '^(5|6|7|8|9|10|11)([^0-9]|$)'
   GROUP BY c.id ORDER BY total DESC,points DESC,c.name`),
  query(`SELECT c.id,c.name class_name,
   COALESCE(SUM(e.quantity) FILTER (WHERE e.status='approved' AND e.material_code IN ('paper','plastic')),0)::numeric(14,2) total,
   COALESCE((SELECT SUM(l.points) FROM point_ledger l JOIN collection_entries pe ON pe.id=l.entry_id WHERE pe.class_id=c.id AND pe.status='approved' AND date_trunc('year',pe.period_month)=date_trunc('year',CURRENT_DATE)),0)::numeric(14,2) points
   FROM classes c JOIN schools s ON s.id=c.school_id LEFT JOIN collection_entries e ON e.class_id=c.id AND date_trunc('year',e.period_month)=date_trunc('year',CURRENT_DATE)
   WHERE c.active=true AND s.status='active' AND c.name ~ '^(5|6|7|8|9|10|11)([^0-9]|$)'
   GROUP BY c.id ORDER BY total DESC,points DESC,c.name`)
 ]);
 res.render('ratings',{title:'Эко-лидеры школы',classes:classes.rows,materials:materials.rows,monthly:monthly.rows,yearly:yearly.rows});
}catch(e){next(e)}});
app.get('/search',async(req,res,next)=>{try{const term=(req.query.q||'').trim();if(!term)return res.render('search',{title:'Поиск',term,results:[]});const like='%'+term+'%';const r=await query(`SELECT * FROM (SELECT 'school' type,id,title,subtitle,url FROM (SELECT id,name title,COALESCE(locality,'') subtitle,'/schools/'||id url FROM schools WHERE status='active' AND (name ILIKE $1 OR locality ILIKE $1)) a UNION ALL SELECT 'news',id,title,category,'/news/'||id FROM news WHERE status='published' AND (title ILIKE $1 OR body ILIKE $1) UNION ALL SELECT 'class',c.id,c.name,s.name,'/schools/'||s.id FROM classes c JOIN schools s ON s.id=c.school_id WHERE c.active AND (c.name ILIKE $1 OR s.name ILIKE $1)) x ORDER BY title LIMIT 50`,[like]);res.render('search',{title:'Поиск',term,results:r.rows});}catch(e){next(e)}});

async function loadPulseEvents(limit=30){
 const r=await query(`SELECT * FROM (
  SELECT 'collection'::text kind,e.created_at happened_at,s.name school_name,
   'Подтверждён сбор вторсырья'::text title,
   m.name||' · '||e.quantity::text||' кг' detail,
   '/schools/'||s.id::text url
  FROM collection_entries e JOIN schools s ON s.id=e.school_id
  JOIN materials m ON m.code=e.material_code
  WHERE e.status='approved' AND s.status='active'
  UNION ALL
  SELECT 'achievement',sa.earned_at,s.name,
   'Получено достижение: '||a.title_ru,'Новое достижение школы','/schools/'||s.id::text
  FROM school_achievements sa JOIN schools s ON s.id=sa.school_id
  JOIN eco_achievements a ON a.id=sa.achievement_id WHERE s.status='active'
  UNION ALL
  SELECT 'mission',ms.created_at,s.name,'Выполнена экологическая миссия',
   m.title_ru,'/missions'
  FROM mission_submissions ms JOIN schools s ON s.id=ms.school_id
  JOIN eco_missions m ON m.id=ms.mission_id
  WHERE ms.status='approved' AND s.status='active'
  UNION ALL
  SELECT 'news',n.created_at,COALESCE(s.name,'ЭкоШкола Ошмяны'),n.title,
   COALESCE(n.category,'Новости'),'/news/'||n.id::text
  FROM news n LEFT JOIN schools s ON s.id=n.school_id WHERE n.status='published'
 ) events ORDER BY happened_at DESC NULLS LAST LIMIT $1`,[limit]);
 return r.rows;
}

app.get('/pulse',async(req,res,next)=>{try{
 const events=await loadPulseEvents(60);
 const stats=await query(`SELECT
  (SELECT COUNT(*)::int FROM schools WHERE status='active') schools,
  (SELECT COUNT(*)::int FROM collection_entries WHERE status='approved') collections,
  (SELECT COALESCE(SUM(quantity),0)::numeric(14,2) FROM collection_entries WHERE status='approved') kilograms,
  (SELECT COUNT(*)::int FROM mission_submissions WHERE status='approved') missions`);
 const kind=['all','collection','mission','achievement','news'].includes(req.query.type)?req.query.type:'all';
 const filtered=kind==='all'?events:events.filter(e=>e.kind===kind);
 res.render('pulse',{title:req.session.lang==='by'?'Пульс ЭкаШколы Ашмяны':'Пульс ЭкоШколы Ошмяны',events:filtered,stats:stats.rows[0],activeType:kind});
}catch(e){next(e)}});

app.get('/news-list',async(req,res,next)=>{try{const r=await query("SELECT n.*,s.name school_name FROM news n LEFT JOIN schools s ON s.id=n.school_id WHERE n.status='published' ORDER BY n.created_at DESC");res.render('news-list',{title:'Новости и мероприятия',items:r.rows});}catch(e){next(e)}});

app.get('/missions',async(req,res,next)=>{try{
 const sid=req.session.user?.role==='school'?req.session.user.school_id:null;
 const r=await query(`SELECT m.*,ms.status submission_status FROM eco_missions m LEFT JOIN mission_submissions ms ON ms.mission_id=m.id AND ms.school_id=$1 WHERE m.active=true AND m.starts_on<=CURRENT_DATE AND (m.ends_on IS NULL OR m.ends_on>=CURRENT_DATE) ORDER BY m.ends_on NULLS LAST,m.created_at DESC`,[sid]);
 const all=req.session.user&&['admin','staff'].includes(req.session.user.role)?await query('SELECT ms.*,m.title_ru,s.name school_name FROM mission_submissions ms JOIN eco_missions m ON m.id=ms.mission_id JOIN schools s ON s.id=ms.school_id ORDER BY ms.created_at DESC LIMIT 50'): {rows:[]};
 res.render('missions',{title:req.session.lang==='by'?'Эказаданні':'Экозадания',missions:r.rows,submissions:all.rows,adminMode:false});
 }catch(e){next(e)}});
app.post('/missions/:id/join',requireSchool,async(req,res,next)=>{try{
 const m=await query('SELECT id FROM eco_missions WHERE id=$1 AND active=true AND starts_on<=CURRENT_DATE AND (ends_on IS NULL OR ends_on>=CURRENT_DATE)',[req.params.id]);
 if(!m.rowCount)return redirectMsg(res,'/missions','Задание уже недоступно.');
 await query('INSERT INTO mission_submissions(mission_id,school_id,note) VALUES($1,$2,$3) ON CONFLICT(mission_id,school_id) DO UPDATE SET note=EXCLUDED.note,status=$4,reviewed_by=NULL,created_at=NOW() WHERE mission_submissions.status=$5',[req.params.id,req.session.user.school_id,(req.body.note||'').trim()||null,'pending','rejected']);
 res.redirect('/missions?message='+encodeURIComponent('Участие отправлено администрации на проверку.'));
 }catch(e){next(e)}});
app.get('/admin/missions',requireAdmin,async(req,res,next)=>{try{
 const [missions,submissions]=await Promise.all([query('SELECT * FROM eco_missions ORDER BY created_at DESC'),query(`SELECT ms.*,m.title_ru,s.name school_name FROM mission_submissions ms JOIN eco_missions m ON m.id=ms.mission_id JOIN schools s ON s.id=ms.school_id ORDER BY ms.created_at DESC LIMIT 100`)]);
 res.render('missions',{title:'Управление экозаданиями',missions:missions.rows,submissions:submissions.rows,adminMode:true});
 }catch(e){next(e)}});
app.post('/admin/missions',requireAdmin,async(req,res,next)=>{try{
 const {title_ru,title_by,description_ru,description_by,points,starts_on,ends_on}=req.body;
 const p=Number(points);
 if(!title_ru||!title_by||!description_ru||!description_by||!Number.isInteger(p)||p<0||p>10000)return redirectMsg(res,'/admin/missions','Заполните названия и описания на двух языках, баллы укажите от 0 до 10000.');
 await query('INSERT INTO eco_missions(title_ru,title_by,description_ru,description_by,points,starts_on,ends_on,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[title_ru,title_by,description_ru,description_by,p,starts_on||new Date().toISOString().slice(0,10),ends_on||null,req.session.user.id]);
 res.redirect('/admin/missions?message='+encodeURIComponent('Экозадание опубликовано.'));
 }catch(e){next(e)}});
app.post('/admin/missions/:id/review',requireAdmin,async(req,res,next)=>{try{
 const status=req.body.status;
 if(!['approved','rejected'].includes(status))return redirectMsg(res,'/admin/missions','Недопустимый статус.');
 const r=await query("UPDATE mission_submissions SET status=$1,reviewed_by=$2 WHERE id=$3 AND status='pending' RETURNING mission_id,school_id",[status,req.session.user.id,req.params.id]);
 if(r.rowCount&&status==='approved'){
  const m=await query('SELECT title_ru,points FROM eco_missions WHERE id=$1',[r.rows[0].mission_id]);
  if(m.rowCount&&Number(m.rows[0].points)>0)await query("INSERT INTO point_ledger(school_id,kind,points,reason,created_by) VALUES($1,'event',$2,$3,$4)",[r.rows[0].school_id,m.rows[0].points,'Выполнение экозадания: '+m.rows[0].title_ru,req.session.user.id]);
  await notify({schoolId:r.rows[0].school_id,title:'Экозадание проверено',body:'Участие подтверждено. Дополнительные баллы начислены.'}); await awardEligibleAchievements(r.rows[0].school_id);
 }
 res.redirect('/admin/missions?message='+encodeURIComponent('Результат проверки сохранён.'));
 }catch(e){next(e)}});
app.post('/admin/missions/:id/status',requireAdmin,async(req,res,next)=>{try{await query('UPDATE eco_missions SET active=$1 WHERE id=$2',[req.body.active==='true',req.params.id]);res.redirect('/admin/missions');}catch(e){next(e)}});
app.get('/achievements',async(req,res,next)=>{try{
 const r=await query(`SELECT a.*,COUNT(sa.id)::int earned_count FROM eco_achievements a LEFT JOIN school_achievements sa ON sa.achievement_id=a.id GROUP BY a.id ORDER BY a.threshold_kg`);
 const earned=await query(`SELECT sa.earned_at,a.title_ru,a.title_by,a.icon,s.name school_name FROM school_achievements sa JOIN eco_achievements a ON a.id=sa.achievement_id JOIN schools s ON s.id=sa.school_id ORDER BY sa.earned_at DESC LIMIT 60`);
 res.render('achievements',{title:req.session.lang==='by'?'Дасягненні':'Достижения',items:r.rows,earned:earned.rows});
 }catch(e){next(e)}});
app.get('/hall-of-fame',async(req,res,next)=>{try{
 const r=await query(`SELECT s.id,s.name,
 (SELECT COUNT(*)::int FROM school_achievements sa WHERE sa.school_id=s.id) badges,
 (SELECT COALESCE(SUM(l.points),0)::numeric(14,2) FROM point_ledger l WHERE l.school_id=s.id) points,
 (SELECT COALESCE(SUM(e.quantity),0)::numeric(14,2) FROM collection_entries e WHERE e.school_id=s.id AND e.status='approved') kg
 FROM schools s WHERE s.status='active'
 ORDER BY badges DESC,points DESC,kg DESC LIMIT 30`);
 res.render('hall-of-fame',{title:req.session.lang==='by'?'Зала славы':'Зал славы',schools:r.rows});
 }catch(e){next(e)}});
app.get('/impact',async(req,res,next)=>{try{
 const [totals,materials,events]=await Promise.all([
 query(`SELECT COALESCE(SUM(quantity),0)::numeric(14,2) kg,COUNT(DISTINCT school_id)::int schools,COUNT(*)::int entries FROM collection_entries WHERE status='approved' AND material_code IN ('paper','plastic')`),
 query(`SELECT m.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) total FROM materials m LEFT JOIN collection_entries e ON e.material_code=m.code AND e.status='approved' WHERE m.enabled=true GROUP BY m.code,m.name ORDER BY total DESC`),
 query("SELECT COUNT(*)::int count FROM mission_submissions WHERE status='approved'")]);
 res.render('impact',{title:req.session.lang==='by'?'Экалагічны вынік':'Экологический результат',totals:totals.rows[0],materials:materials.rows,events:events.rows[0]});
 }catch(e){next(e)}});
app.get('/seasons',async(req,res,next)=>{try{
 const [month,year]=await Promise.all([
 query(`SELECT s.id,s.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) total FROM schools s LEFT JOIN collection_entries e ON e.school_id=s.id AND e.status='approved' AND date_trunc('month',e.period_month)=date_trunc('month',CURRENT_DATE) WHERE s.status='active' GROUP BY s.id ORDER BY total DESC LIMIT 20`),
 query(`SELECT s.id,s.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) total FROM schools s LEFT JOIN collection_entries e ON e.school_id=s.id AND e.status='approved' AND date_trunc('year',e.period_month)=date_trunc('year',CURRENT_DATE) WHERE s.status='active' GROUP BY s.id ORDER BY total DESC LIMIT 20`)]);
 res.render('seasons',{title:req.session.lang==='by'?'Экасезоны':'Экосезоны',month:month.rows,year:year.rows});
 }catch(e){next(e)}});

app.get('/world',async(req,res,next)=>{try{
 const [totals,leaders]=await Promise.all([
 query(`SELECT COALESCE(SUM(quantity),0)::numeric(14,2) kg,COUNT(DISTINCT school_id)::int schools FROM collection_entries WHERE status='approved'`),
 query(`SELECT s.id,s.name,s.avatar_code,COALESCE(SUM(e.quantity),0)::numeric(14,2) kg FROM schools s LEFT JOIN collection_entries e ON e.school_id=s.id AND e.status='approved' WHERE s.status='active' GROUP BY s.id ORDER BY kg DESC LIMIT 8`)]);
 const stages=[
  {kg:0,name:'Пробуждение планеты',nameBy:'Абуджэнне планеты',icon:'🌍',desc:'Первый росток новой экологической истории','descBy':'Першы парастак новай экалагічнай гісторыі'},
  {kg:100,name:'Зелёные долины',nameBy:'Зялёныя даліны',icon:'🌱',desc:'Появляются первые леса и зелёные зоны','descBy':'З’яўляюцца першыя лясы і зялёныя зоны'},
  {kg:500,name:'Лес живых историй',nameBy:'Лес жывых гісторый',icon:'🌳',desc:'Растут леса, возвращаются лесные жители','descBy':'Растуць лясы, вяртаюцца лясныя жыхары'},
  {kg:1000,name:'Город чистой энергии',nameBy:'Горад чыстай энергіі',icon:'🏙️',desc:'Открываются экостанции и чистые улицы','descBy':'Адкрываюцца экастанцыі і чыстыя вуліцы'},
  {kg:2500,name:'Океан жизни',nameBy:'Акіян жыцця',icon:'🐬',desc:'Восстанавливаются водные пространства','descBy':'Аднаўляюцца водныя прасторы'},
  {kg:5000,name:'Заповедник будущего',nameBy:'Запаведнік будучыні',icon:'🦋',desc:'Появляется большой природный заповедник','descBy':'З’яўляецца вялікі прыродны запаведнік'},
  {kg:10000,name:'Экополис будущего',nameBy:'Экапаліс будучыні',icon:'✨',desc:'Район достигает легендарного экологического уровня','descBy':'Раён дасягае легендарнага экалагічнага ўзроўню'}
 ];
 const kg=Number(totals.rows[0].kg||0);
 let stageIndex=0;for(let i=0;i<stages.length;i++)if(kg>=stages[i].kg)stageIndex=i;
 const current=stages[stageIndex],next=stages[stageIndex+1]||null;
 const progress=next?Math.max(0,Math.min(100,(kg-current.kg)/(next.kg-current.kg)*100)):100;
 res.render('world',{title:req.session.lang==='by'?'Віртуальны свет':'Виртуальный мир',totals:totals.rows[0],leaders:leaders.rows,stages,current,next,progress});
 }catch(e){next(e)}});
app.get('/battles',async(req,res,next)=>{try{
 const [rank,month]=await Promise.all([
 query(`SELECT s.id,s.name,s.avatar_code,
  COALESCE(SUM(e.quantity),0)::numeric(14,2) kg,
  (SELECT COALESCE(SUM(p.points),0)::numeric(14,2) FROM point_ledger p WHERE p.school_id=s.id) points,
  (SELECT COUNT(*)::int FROM school_achievements a WHERE a.school_id=s.id) badges
  FROM schools s LEFT JOIN collection_entries e ON e.school_id=s.id AND e.status='approved' AND date_trunc('month',e.period_month)=date_trunc('month',CURRENT_DATE)
  WHERE s.status='active' GROUP BY s.id ORDER BY kg DESC,points DESC LIMIT 30`),
 query("SELECT to_char(CURRENT_DATE,'TMMonth YYYY') label")]);
 res.render('battles',{title:req.session.lang==='by'?'Экабатлы':'Эко-баттлы',schools:rank.rows,monthLabel:month.rows[0].label});
 }catch(e){next(e)}});
app.post('/school/avatar',requireSchool,async(req,res,next)=>{try{
 const code=String(req.body.avatar_code||'');
 const option=SCHOOL_AVATARS.find(x=>x.code===code);
 if(!option)return redirectMsg(res,'/school-panel','Неизвестный персонаж команды.');
 const p=await query('SELECT COALESCE(SUM(points),0) total FROM point_ledger WHERE school_id=$1',[req.session.user.school_id]);
 if(Number(p.rows[0].total)<option.points)return redirectMsg(res,'/school-panel','Этот персонаж пока закрыт. Наберите больше баллов!');
 await query('UPDATE schools SET avatar_code=$1 WHERE id=$2',[code,req.session.user.school_id]);
 res.redirect('/school-panel?message='+encodeURIComponent('Персонаж команды обновлён!'));
 }catch(e){next(e)}});
app.get('/news/:id',async(req,res,next)=>{try{const r=await query(`SELECT n.*,s.name school_name FROM news n LEFT JOIN schools s ON s.id=n.school_id WHERE n.id=$1 AND n.status='published'`,[req.params.id]);if(!r.rowCount)return res.status(404).render('error',{title:'Не найдено',message:'Материал не найден.'});res.render('news-detail',{title:r.rows[0].title,item:r.rows[0]});}catch(e){next(e)}});

// Регистрация учителей: доступ появляется только после одобрения заявки.
app.get('/register-teacher',async(req,res,next)=>{try{const schools=await query("SELECT id,name,locality FROM schools WHERE status='active' ORDER BY name");res.render('teacher-register',{title:'Регистрация учителя',schools:schools.rows,success:null});}catch(e){next(e)}});
app.post('/register-teacher',loginLimiter,async(req,res,next)=>{try{
 const name=String(req.body.name||'').trim(),email=String(req.body.email||'').trim().toLowerCase(),password=String(req.body.password||''),schoolId=Number(req.body.school_id),className=String(req.body.class_name||'').trim();
 const schools=await query("SELECT id,name,locality FROM schools WHERE status='active' ORDER BY name");
 if(name.length<3||!email||password.length<10||!Number.isInteger(schoolId)||className.length<1||className.length>40)return res.status(400).render('teacher-register',{title:'Регистрация учителя',schools:schools.rows,success:null,error:'Проверьте поля. Пароль должен содержать не менее 10 символов.'});
 const school=await query("SELECT id FROM schools WHERE id=$1 AND status='active'",[schoolId]);if(!school.rowCount)return redirectMsg(res,'/register-teacher','Выберите действующую школу.');
 const exists=await query("SELECT id FROM users WHERE lower(email)=lower($1) UNION ALL SELECT id FROM teacher_registration_requests WHERE lower(email)=lower($1) AND status='pending' LIMIT 1",[email]);if(exists.rowCount)return redirectMsg(res,'/register-teacher','Этот адрес уже используется или ожидает подтверждения.');
 const hash=await bcrypt.hash(password,12);
 await query("INSERT INTO teacher_registration_requests(name,email,password_hash,school_id,class_name) VALUES($1,$2,$3,$4,$5)",[name,email,hash,schoolId,className]);
 await notify({schoolId,title:'Новая заявка учителя',body:name+' подал(а) заявку на класс '+className+'.'});
 res.render('teacher-register',{title:'Заявка отправлена',schools:[],success:'Заявка отправлена. Доступ появится после подтверждения завучом школы или главным администратором.'});
 }catch(e){if(e.code==='23505')return redirectMsg(res,'/register-teacher','Заявка с такими данными уже существует.');next(e)}});
 
// Login, registration request, feedback
app.get('/login',(req,res)=>res.render('login',{title:'Вход'}));
app.post('/login',loginLimiter,async(req,res,next)=>{try{
 const {email,password}=req.body;
 const r=await query('SELECT u.*,s.name school_name FROM users u LEFT JOIN schools s ON s.id=u.school_id WHERE lower(email)=lower($1)',[String(email||'').trim()]);
 const u=r.rows[0];
 if(!u||!u.active||!(await bcrypt.compare(String(password||''),u.password_hash)))return res.status(401).render('login',{title:'Вход',error:'Неверный логин или пароль.'});
 const authenticatedUser={id:u.id,name:u.name,email:u.email,role:u.role,school_id:u.school_id,school_name:u.school_name,class_id:u.class_id};
 const returnTo=req.session.returnTo;
 const safeReturnTo=typeof returnTo==='string'&&returnTo.startsWith('/')&&!returnTo.startsWith('//')?returnTo:'/dashboard';
 // Rotate the session identifier after authentication to prevent session fixation.
 await new Promise((resolve,reject)=>req.session.regenerate(error=>error?reject(error):resolve()));
 req.session.user=authenticatedUser;
 await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
 await audit(authenticatedUser,'login');
 res.redirect(safeReturnTo);
}catch(e){next(e)}});
app.post('/logout',requireAuth,async(req,res)=>{await audit(req.session.user,'logout');req.session.destroy(()=>res.redirect('/'));});
app.get('/register-school',(req,res)=>res.render('register',{title:'Подключение к ЭкоШколе Ошмяны'}));
app.post('/register-school',(req,res)=>res.redirect(303,'/register-teacher'));
app.get('/feedback',(req,res)=>{const x=2+Math.floor(Math.random()*8),y=1+Math.floor(Math.random()*8);req.session.captchaAnswer=x+y;res.locals.captchaQuestion=`Сколько будет ${x} + ${y}?`;res.render('feedback',{title:'Обратная связь'});});
app.post('/feedback',loginLimiter,async(req,res,next)=>{try{const {name,contact,subject,message,answer}=req.body;const a=Number(req.session.captchaAnswer);if(!name||!contact||!subject||!message||!(await verifyCaptcha(req)))return res.status(400).render('feedback',{title:'Обратная связь',error:'Проверьте заполнение полей и ответ на проверочный вопрос.'});await query('INSERT INTO feedback(name,contact,subject,message) VALUES($1,$2,$3,$4)',[name,contact,subject,message]);req.session.captchaAnswer=null;res.render('feedback',{title:'Обратная связь',success:'Сообщение отправлено администрации.'});}catch(e){next(e)}});

async function reviewTeacherRequest(req,res,id,schoolScope){
 const back=schoolScope?'/deputy-panel':'/admin/teacher-requests',status=String(req.body.status||'');
 if(!['approved','rejected'].includes(status))return redirectMsg(res,back,'Выберите действие.');
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const found=await client.query("SELECT * FROM teacher_registration_requests WHERE id=$1 AND status='pending'"+(schoolScope?' AND school_id=$2':'')+" FOR UPDATE",schoolScope?[id,schoolScope]:[id]);
  if(!found.rowCount){await client.query('ROLLBACK');return redirectMsg(res,back,'Заявка уже обработана или не относится к вашей школе.');}
  const r=found.rows[0];
  if(status==='approved'){
   const ins=await client.query("INSERT INTO classes(school_id,name) VALUES($1,$2) ON CONFLICT(school_id,name) DO NOTHING RETURNING id",[r.school_id,r.class_name]);
   const cls=ins.rowCount?ins.rows[0]:(await client.query("SELECT id FROM classes WHERE school_id=$1 AND lower(name)=lower($2) FOR UPDATE",[r.school_id,r.class_name])).rows[0];
   if(!cls)throw new Error('Не удалось создать класс.');
   const busy=await client.query("SELECT id FROM users WHERE class_id=$1 AND role='teacher' AND active=true",[cls.id]);
   if(busy.rowCount)throw new Error('У этого класса уже есть ответственный учитель.');
   await client.query("INSERT INTO users(name,email,password_hash,role,school_id,class_id) VALUES($1,$2,$3,'teacher',$4,$5)",[r.name,r.email,r.password_hash,r.school_id,cls.id]);
  }
  await client.query("UPDATE teacher_registration_requests SET status=$1,reviewed_by=$2,reviewed_at=NOW() WHERE id=$3",[status,req.session.user.id,r.id]);
  await client.query('COMMIT');
  await audit(req.session.user,status==='approved'?'approve_teacher':'reject_teacher','teacher_registration_requests',r.id,{school_id:r.school_id,class_name:r.class_name});
  await notify({schoolId:r.school_id,title:status==='approved'?'Учитель зарегистрирован':'Заявка учителя отклонена',body:status==='approved'?'Заявка '+r.name+' на класс '+r.class_name+' подтверждена.':'Заявка '+r.name+' не была одобрена.'});
  return redirectMsg(res,back,status==='approved'?'Учитель зарегистрирован, класс закреплён за ним.':'Заявка отклонена.');
 }catch(e){await client.query('ROLLBACK');if(e.code==='23505')return redirectMsg(res,back,'Этот класс уже закреплён за другим учителем или адрес уже используется.');if(e.message==='У этого класса уже есть ответственный учитель.')return redirectMsg(res,back,e.message);throw e;}
 finally{client.release();}
}

/* Грамоты завуча и внутренний канал связи с главным администратором. */
app.get('/deputy/certificates',requireDeputy,async(req,res,next)=>{try{
 const r=await query('SELECT * FROM manual_certificates WHERE school_id=$1 ORDER BY created_at DESC LIMIT 100',[req.session.user.school_id]);
 const school=await query('SELECT name FROM schools WHERE id=$1',[req.session.user.school_id]);
 const students=await query('SELECT full_name FROM students WHERE school_id=$1 ORDER BY full_name',[req.session.user.school_id]);
 const classes=await query('SELECT name FROM classes WHERE school_id=$1 AND active=true ORDER BY name',[req.session.user.school_id]);
 res.render('deputy-certificates',{title:'Конструктор грамот',items:r.rows,school:school.rows[0],students:students.rows,classes:classes.rows});
}catch(e){next(e)}});
app.post('/deputy/certificates',requireDeputy,async(req,res,next)=>{try{
 const kind=String(req.body.recipient_type||'student');let recipient=String(req.body.recipient_name||'').trim();
 const className=String(req.body.class_name||'').trim(),reason=String(req.body.reason||'').trim(),achievement=String(req.body.achievement||'').trim();
 if(kind==='school'){const ownSchool=await query('SELECT name FROM schools WHERE id=$1',[req.session.user.school_id]);recipient=ownSchool.rows[0]?.name||'';}
 if(!['student','class','school'].includes(kind)||recipient.length<2||recipient.length>180||reason.length<5||reason.length>500||achievement.length>180)return redirectMsg(res,'/deputy/certificates','Проверьте получателя и основание для награждения.');
 if(kind==='class'&&!(await query('SELECT id FROM classes WHERE school_id=$1 AND name=$2 AND active=true',[req.session.user.school_id,recipient])).rowCount)return redirectMsg(res,'/deputy/certificates','Выберите класс своей школы.');
 if(kind==='student'&&!(await query('SELECT id FROM students WHERE school_id=$1 AND full_name=$2',[req.session.user.school_id,recipient])).rowCount)return redirectMsg(res,'/deputy/certificates','Ученик не найден в списке вашей школы.');
 const r=await query('INSERT INTO manual_certificates(school_id,recipient_type,recipient_name,class_name,reason,achievement,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',[req.session.user.school_id,kind,recipient,className||null,reason,achievement||null,req.session.user.id]);
 await audit(req.session.user,'create_manual_certificate','manual_certificates',r.rows[0].id,{recipient_type:kind,recipient_name:recipient});
 res.redirect('/deputy/certificates?message='+encodeURIComponent('Грамота создана.'));
}catch(e){next(e)}});
app.get('/deputy/certificates/:id/pdf',requireDeputy,async(req,res,next)=>{try{
 const r=await query('SELECT mc.*,s.name school_name FROM manual_certificates mc JOIN schools s ON s.id=mc.school_id WHERE mc.id=$1 AND mc.school_id=$2',[req.params.id,req.session.user.school_id]);
 if(!r.rowCount)return res.status(404).render('error',{title:'Грамота не найдена',message:'Грамота не найдена или у вас нет доступа.'});
 const c=r.rows[0],doc=new PDFDocument({size:'A4',layout:'landscape',margin:0});
 res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition','inline; filename="gramota-'+c.id+'.pdf"');res.setHeader('Cache-Control','private, no-store');doc.pipe(res);
 doc.registerFont('Eco',__dirname+'/../public/fonts/DejaVuSans.ttf');
 const W=doc.page.width,H=doc.page.height,dark='#082F27',green='#087B58',gold='#D6AD55',cream='#FFFDF4';
 doc.rect(0,0,W,H).fill(dark);doc.roundedRect(25,25,W-50,H-50,18).fill(cream).lineWidth(5).stroke(gold);doc.roundedRect(38,38,W-76,H-76,13).lineWidth(1.5).stroke(green);
 doc.font('Eco').fontSize(13).fillColor(green).text('Э К О Ш К О Л А   О Ш М Я Н Ы',0,62,{width:W,align:'center'});
 doc.fontSize(35).fillColor(dark).text('ГРАМОТА',0,115,{width:W,align:'center',characterSpacing:3});
 doc.fontSize(12).fillColor(green).text('НАГРАЖДАЕТСЯ',0,165,{width:W,align:'center'});
 doc.moveTo(130,195).lineTo(W-130,195).lineWidth(1.5).stroke(gold);
 doc.fontSize(c.recipient_name.length>45?22:30).fillColor(dark).text(c.recipient_name,75,212,{width:W-150,align:'center'});
 doc.moveTo(130,265).lineTo(W-130,265).lineWidth(1.5).stroke(gold);
 doc.fontSize(15).fillColor(green).text(c.achievement||'за активное участие в экологической жизни школы',80,285,{width:W-160,align:'center'});
 doc.fontSize(12).fillColor(dark).text(c.reason,100,330,{width:W-200,align:'center',lineGap:5});
 if(c.class_name)doc.fontSize(11).fillColor(green).text('Класс: '+c.class_name,0,390,{width:W,align:'center'});
 doc.fontSize(11).fillColor(dark).text(c.school_name,70,440,{width:W-140,align:'center'});
 doc.fontSize(10).fillColor('#55766B').text('Дата: '+new Date(c.created_at).toLocaleDateString('ru-RU'),90,H-105,{width:250});
 doc.moveTo(W-300,H-105).lineTo(W-90,H-105).lineWidth(1).stroke(gold);doc.fontSize(9).fillColor('#55766B').text('Подпись',W-280,H-92,{width:170,align:'center'});doc.end();
}catch(e){next(e)}});
app.get('/deputy/messages',requireDeputy,async(req,res,next)=>{try{
 const r=await query('SELECT m.*,u.name sender_name FROM deputy_messages m JOIN users u ON u.id=m.sender_id WHERE m.school_id=$1 ORDER BY m.created_at ASC LIMIT 250',[req.session.user.school_id]);
 await query("UPDATE deputy_messages SET read_at=NOW() WHERE school_id=$1 AND sender_role='admin' AND read_at IS NULL",[req.session.user.school_id]);
 res.render('deputy-messages',{title:'Связь с главным администратором',items:r.rows,schoolName:req.session.user.school_name});
}catch(e){next(e)}});
app.post('/deputy/messages',requireDeputy,async(req,res,next)=>{try{
 const kind=String(req.body.kind||'message'),subject=String(req.body.subject||'').trim(),body=String(req.body.body||'').trim();
 if(!['message','news','task','info'].includes(kind)||subject.length<3||subject.length>160||body.length<10||body.length>4000)return redirectMsg(res,'/deputy/messages','Заполните тему и сообщение (не менее 10 символов).');
 await query("INSERT INTO deputy_messages(school_id,sender_id,sender_role,kind,subject,body) VALUES($1,$2,'deputy',$3,$4,$5)",[req.session.user.school_id,req.session.user.id,kind,subject,body]);
 const admins=await query("SELECT id FROM users WHERE role='admin' AND active=true");
 for(const admin of admins.rows)await notify({userId:admin.id,schoolId:null,title:'Новое сообщение от завуча',body:subject});
 res.redirect('/deputy/messages?message='+encodeURIComponent('Сообщение отправлено.'));
}catch(e){next(e)}});
app.get('/admin/deputy-messages',requireMainAdmin,async(req,res,next)=>{try{
 const schools=await query("SELECT s.id,s.name,COUNT(m.id)::int message_count,MAX(m.created_at) last_message FROM schools s LEFT JOIN deputy_messages m ON m.school_id=s.id GROUP BY s.id ORDER BY MAX(m.created_at) DESC NULLS LAST,s.name");
 const selected=Number(req.query.school_id)||schools.rows.find(s=>s.message_count>0)?.id||schools.rows[0]?.id||null;
 let items=[];if(selected){const r=await query('SELECT m.*,u.name sender_name FROM deputy_messages m JOIN users u ON u.id=m.sender_id WHERE m.school_id=$1 ORDER BY m.created_at ASC LIMIT 300',[selected]);items=r.rows;await query("UPDATE deputy_messages SET read_at=NOW() WHERE school_id=$1 AND sender_role='deputy' AND read_at IS NULL",[selected]);}
 res.render('admin-deputy-messages',{title:'Сообщения завучей',schools:schools.rows,selectedSchoolId:selected,items});
}catch(e){next(e)}});
app.post('/admin/deputy-messages/:id/reply',requireMainAdmin,async(req,res,next)=>{try{
 const body=String(req.body.body||'').trim(),status=String(req.body.status||'answered');
 if(body.length<2||body.length>4000||!['answered','approved','rejected','revision'].includes(status))return redirectMsg(res,'/admin/deputy-messages','Проверьте ответ.');
 const r=await query("UPDATE deputy_messages SET admin_reply=$1,status=$2,replied_by=$3,replied_at=NOW() WHERE id=$4 RETURNING school_id,subject",[body,status,req.session.user.id,req.params.id]);
 if(!r.rowCount)return redirectMsg(res,'/admin/deputy-messages','Сообщение не найдено.');
 await notify({userId:null,schoolId:r.rows[0].school_id,title:'Ответ главного администратора',body:'Получен ответ на сообщение: '+r.rows[0].subject});
 await audit(req.session.user,'reply_deputy_message','deputy_messages',req.params.id,{status});
 res.redirect('/admin/deputy-messages?school_id='+r.rows[0].school_id);
}catch(e){next(e)}});

app.get('/deputy/materials/:code/qr.png',requireDeputy,async(req,res,next)=>{try{
 const m=await query('SELECT code FROM materials WHERE code=$1 AND enabled=true',[req.params.code]);
 if(!m.rowCount)return res.sendStatus(404);
 const base=(process.env.APP_URL||`${req.protocol}://${req.get('host')}`).replace(/\/$/,'');
 const target=`${base}/teacher/entries/new?material_code=${encodeURIComponent(m.rows[0].code)}`;
 const png=await QRCode.toBuffer(target,{type:'png',width:420,margin:2,errorCorrectionLevel:'H'});
 res.setHeader('Content-Type','image/png');res.setHeader('Cache-Control','private, no-store');res.send(png);
}catch(e){next(e)}});
 
app.get('/deputy-panel',requireDeputy,async(req,res,next)=>{try{
 const sid=req.session.user.school_id;
 const [school,requests,teachers,classes,materials]=await Promise.all([
 query('SELECT * FROM schools WHERE id=$1',[sid]),
 query("SELECT * FROM teacher_registration_requests WHERE school_id=$1 AND status='pending' ORDER BY created_at",[sid]),
 query("SELECT u.id,u.name,u.email,c.name class_name,u.active FROM users u LEFT JOIN classes c ON c.id=u.class_id WHERE u.school_id=$1 AND u.role='teacher' ORDER BY c.name",[sid]),
 query("SELECT id,name,students FROM classes WHERE school_id=$1 AND active=true ORDER BY name",[sid]),
 query("SELECT code,name FROM materials WHERE enabled=true ORDER BY name")
 ]);
 const pendingEntries=await query(`SELECT e.id,e.quantity,e.created_at,e.certificate_type,e.student_name,m.name material_name,c.name class_name FROM collection_entries e JOIN materials m ON m.code=e.material_code LEFT JOIN classes c ON c.id=e.class_id WHERE e.school_id=$1 AND e.status='pending' ORDER BY e.created_at DESC LIMIT 50`,[sid]);
 res.render('deputy-dashboard',{title:'Кабинет завуча',school:school.rows[0],requests:requests.rows,teachers:teachers.rows,classes:classes.rows,classCount:classes.rowCount,materials:materials.rows,entries:pendingEntries.rows});
 }catch(e){next(e)}});
app.post('/deputy/classes',requireDeputy,async(req,res,next)=>{try{
 const name=String(req.body.name||'').trim().replace(/\s+/g,' ');
 if(!/^(5|6|7|8|9|10|11)\s*[А-ЯЁA-Z]?(?:\s*класс)?$/i.test(name))return redirectMsg(res,'/deputy-panel','Введите класс с 5-го по 11-й, например 5А или 10Б.');
 const result=await query('INSERT INTO classes(school_id,name) VALUES($1,$2) ON CONFLICT(school_id,name) DO NOTHING RETURNING id',[req.session.user.school_id,name]);
 if(!result.rowCount)return redirectMsg(res,'/deputy-panel','Такой класс уже добавлен.');
 await audit(req.session.user,'create_class','classes',result.rows[0].id,{name});
 redirectMsg(res,'/deputy-panel','Класс '+name+' добавлен. Список учеников можно заполнить позже.');
 }catch(e){next(e)}});
app.post('/deputy/entries',requireDeputy,async(req,res,next)=>{try{
 const sid=req.session.user.school_id,classId=Number(req.body.class_id),quantity=Number(req.body.quantity),material=String(req.body.material_code||'');
 const cls=await query('SELECT id,name FROM classes WHERE id=$1 AND school_id=$2 AND active=true',[classId,sid]);
 if(!cls.rowCount)return redirectMsg(res,'/deputy-panel','Выберите действующий класс вашей школы.');
 if(!Number.isFinite(quantity)||quantity<=0)return redirectMsg(res,'/deputy-panel','Укажите количество больше нуля.');
 const mat=await query('SELECT code FROM materials WHERE code=$1 AND enabled=true',[material]);
 if(!mat.rowCount)return redirectMsg(res,'/deputy-panel','Выберите бумагу или пластик.');
 const ins=await query("INSERT INTO collection_entries(school_id,class_id,material_code,quantity,period_month,note,created_by,certificate_type,student_name) VALUES($1,$2,$3,$4,$5,$6,$7,'class',NULL) RETURNING id",[sid,classId,material,quantity,monthStart(req.body.period_month),String(req.body.note||'').slice(0,500)||'Запись внесена завучем',req.session.user.id]);
 await query("INSERT INTO entry_history(entry_id,action,details,actor_id) VALUES($1,'created',$2,$3)",[ins.rows[0].id,JSON.stringify({quantity,material_code:material,class_name:cls.rows[0].name,recipient_type:'class',created_by:'deputy'}),req.session.user.id]);
 await notify({schoolId:sid,title:'Новая запись о сборе',body:'Завуч зарегистрировал сбор от имени класса '+cls.rows[0].name+'. Запись ожидает подтверждения.'});
 await audit(req.session.user,'deputy_create_entry','collection_entries',ins.rows[0].id,{class_id:classId,material_code:material,quantity});
 redirectMsg(res,'/deputy-panel','Сбор класса '+cls.rows[0].name+' записан и отправлен на подтверждение.');
 }catch(e){next(e)}});
app.post('/deputy/teacher-requests/:id',requireDeputy,async(req,res,next)=>{try{await reviewTeacherRequest(req,res,req.params.id,req.session.user.school_id);}catch(e){next(e)}});
app.get('/deputy/teachers/:id/edit',requireDeputy,async(req,res,next)=>{try{
 const u=await query("SELECT id,name,email,role,school_id,class_id,active FROM users WHERE id=$1 AND role='teacher' AND school_id=$2",[req.params.id,req.session.user.school_id]);
 if(!u.rowCount)return redirectMsg(res,'/deputy-panel','Учитель не найден в вашей школе.');
 const classes=await query('SELECT id,school_id,name FROM classes WHERE school_id=$1 AND active=true ORDER BY name',[req.session.user.school_id]);
 res.render('user-edit',{title:'Редактирование учителя',account:u.rows[0],schools:[],classes:classes.rows,action:'/deputy/teachers/'+u.rows[0].id+'/edit',deputyMode:true});
}catch(e){next(e)}});
app.post('/deputy/teachers/:id/edit',requireDeputy,async(req,res,next)=>{try{
 const u=await query("SELECT id FROM users WHERE id=$1 AND role='teacher' AND school_id=$2",[req.params.id,req.session.user.school_id]);
 if(!u.rowCount)return redirectMsg(res,'/deputy-panel','Учитель не найден в вашей школе.');
 const name=String(req.body.name||'').trim(),email=String(req.body.email||'').trim().toLowerCase(),classId=Number(req.body.class_id),password=String(req.body.password||''),active=req.body.active==='on';
 if(name.length<3||name.length>120||!/^\S+@\S+\.\S+$/.test(email)||(password&&password.length<10))return redirectMsg(res,'/deputy/teachers/'+req.params.id+'/edit','Проверьте ФИО, почту и пароль (не менее 10 символов).');
 const cls=await query('SELECT id FROM classes WHERE id=$1 AND school_id=$2 AND active=true',[classId,req.session.user.school_id]);
 if(!cls.rowCount)return redirectMsg(res,'/deputy/teachers/'+req.params.id+'/edit','Выберите действующий класс вашей школы.');
 if(active){const busy=await query("SELECT id FROM users WHERE role='teacher' AND active=true AND class_id=$1 AND id<>$2",[classId,req.params.id]);if(busy.rowCount)return redirectMsg(res,'/deputy/teachers/'+req.params.id+'/edit','У этого класса уже есть активный учитель.');}
 const hash=password?await bcrypt.hash(password,12):null;
 if(hash)await query('UPDATE users SET name=$1,email=$2,class_id=$3,active=$4,password_hash=$5 WHERE id=$6 AND school_id=$7',[name,email,classId,active,hash,req.params.id,req.session.user.school_id]);
 else await query('UPDATE users SET name=$1,email=$2,class_id=$3,active=$4 WHERE id=$5 AND school_id=$6',[name,email,classId,active,req.params.id,req.session.user.school_id]);
 try{await query('DELETE FROM "session" WHERE sess->\'user\'->>\'id\'=$1',[String(req.params.id)]);}catch{}
 await audit(req.session.user,'update_teacher','users',req.params.id,{class_id:classId,active});
 redirectMsg(res,'/deputy-panel','Данные учителя обновлены. Ему нужно войти заново.');
}catch(e){if(e.code==='23505')return redirectMsg(res,'/deputy-panel','Такой адрес электронной почты уже используется.');next(e)}});
app.post('/deputy/teachers/:id/delete',requireDeputy,async(req,res,next)=>{try{
 if(req.body.confirm!=='DELETE')return redirectMsg(res,'/deputy-panel','Подтвердите удаление учётной записи.');
 const u=await query("SELECT id,email FROM users WHERE id=$1 AND role='teacher' AND school_id=$2",[req.params.id,req.session.user.school_id]);
 if(!u.rowCount)return redirectMsg(res,'/deputy-panel','Учитель не найден в вашей школе.');
 await query('DELETE FROM users WHERE id=$1 AND school_id=$2',[req.params.id,req.session.user.school_id]);
 try{await query('DELETE FROM "session" WHERE sess->\'user\'->>\'id\'=$1',[String(req.params.id)]);}catch{}
 await audit(req.session.user,'delete_teacher','users',req.params.id,{email:u.rows[0].email,school_id:req.session.user.school_id});
 redirectMsg(res,'/deputy-panel','Учётная запись учителя удалена.');
}catch(e){next(e)}});

app.get('/teacher-panel',requireTeacher,async(req,res,next)=>{try{
 const u=req.session.user;
 const [cls,entries,students]=await Promise.all([
  query("SELECT c.name class_name,s.name school_name,c.students,COUNT(st.id)::int roster_count FROM classes c JOIN schools s ON s.id=c.school_id LEFT JOIN students st ON st.class_id=c.id AND st.school_id=c.school_id WHERE c.id=$1 AND c.school_id=$2 GROUP BY c.id,s.id",[u.class_id,u.school_id]),
  query("SELECT e.*,m.name material_name FROM collection_entries e JOIN materials m ON m.code=e.material_code WHERE e.class_id=$1 AND e.school_id=$2 ORDER BY e.created_at DESC LIMIT 30",[u.class_id,u.school_id]),
  query("SELECT id,full_name FROM students WHERE class_id=$1 AND school_id=$2 ORDER BY normalized_name,full_name",[u.class_id,u.school_id])
 ]);
 if(!cls.rowCount)return res.status(403).render('error',{title:'Нет доступа',message:'Класс больше не доступен.'});
 res.render('teacher-dashboard',{title:'Кабинет учителя',classInfo:cls.rows[0],entries:entries.rows,students:students.rows});
 }catch(e){next(e)}});
app.get('/teacher/students/template.xlsx',requireTeacher,async(req,res,next)=>{try{
 const wb=new ExcelJS.Workbook(),ws=wb.addWorksheet('Ученики');
 ws.addRow(['ФИО ученика']);ws.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};
 ws.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF176B52'}};
 ws.getCell('A1').note='Одна строка — один ученик. Указывайте только ФИО. Не добавляйте телефоны, адреса и даты рождения.';
 ws.columns=[{width:42}];ws.views=[{state:'frozen',ySplit:1}];ws.autoFilter={from:'A1',to:'A1'};
 res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
 res.setHeader('Content-Disposition','attachment; filename="shablon-uchenikov-klassa.xlsx"');
 await wb.xlsx.write(res);res.end();
 }catch(e){next(e)}});
app.get('/teacher/students.xlsx',requireTeacher,async(req,res,next)=>{try{
 const u=req.session.user,r=await query('SELECT full_name FROM students WHERE class_id=$1 AND school_id=$2 ORDER BY normalized_name,full_name',[u.class_id,u.school_id]);
 const wb=new ExcelJS.Workbook(),ws=wb.addWorksheet('Ученики');ws.addRow(['ФИО ученика']);r.rows.forEach(x=>ws.addRow([x.full_name]));
 ws.getRow(1).font={bold:true};ws.columns=[{width:42}];ws.views=[{state:'frozen',ySplit:1}];ws.autoFilter={from:'A1',to:`A${Math.max(1,r.rowCount+1)}`};
 res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
 res.setHeader('Content-Disposition','attachment; filename="ucheniki-moego-klassa.xlsx"');
 await wb.xlsx.write(res);res.end();
 }catch(e){next(e)}});
app.post('/teacher/students',requireTeacher,async(req,res,next)=>{let client;try{
 const u=req.session.user,fullName=String(req.body.full_name||'').replace(/[\u0000-\u001f]/g,' ').replace(/\s+/g,' ').trim();
 if(fullName.length<3||fullName.length>120)return redirectMsg(res,'/teacher-panel','Укажите корректное ФИО ученика (от 3 до 120 символов).');
 const normalized=fullName.toLocaleLowerCase('ru-RU');client=await pool.connect();await client.query('BEGIN');
 const cls=await client.query('SELECT students FROM classes WHERE id=$1 AND school_id=$2 AND active=true FOR UPDATE',[u.class_id,u.school_id]);
 if(!cls.rowCount){await client.query('ROLLBACK');return res.sendStatus(403);}
 const ins=await client.query('INSERT INTO students(school_id,class_id,full_name,normalized_name,created_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(class_id,normalized_name) DO NOTHING RETURNING id',[u.school_id,u.class_id,fullName,normalized,u.id]);
 if(!ins.rowCount){await client.query('ROLLBACK');return redirectMsg(res,'/teacher-panel','Такой ученик уже есть в списке класса.');}
 const counts=await client.query('UPDATE classes SET students=(SELECT COUNT(*)::int FROM students WHERE class_id=$1) WHERE id=$1 RETURNING students',[u.class_id]);
 await client.query('UPDATE schools SET students=(SELECT COALESCE(SUM(students),0)::int FROM classes WHERE school_id=$1 AND active=true) WHERE id=$1',[u.school_id]);
 await client.query('INSERT INTO student_history(school_id,class_id,old_count,new_count,changed_by) VALUES($1,$2,$3,$4,$5)',[u.school_id,u.class_id,Number(cls.rows[0].students)||0,counts.rows[0].students,u.id]);
 await client.query('COMMIT');await audit(u,'add_student','students',ins.rows[0].id,{class_id:u.class_id});
 await notify({schoolId:u.school_id,title:'Список учеников обновлён',body:'Учитель добавил ученика в свой класс. Численность школы пересчитана.'});
 redirectMsg(res,'/teacher-panel','Ученик добавлен. Численность класса и школы обновлена.');
 }catch(e){if(client)try{await client.query('ROLLBACK')}catch{};next(e)}finally{if(client)client.release();}});

app.post('/teacher/students/:id/delete',requireTeacher,async(req,res,next)=>{let client;try{
 const u=req.session.user,id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return redirectMsg(res,'/teacher-panel','Ученик не найден.');
 client=await pool.connect();await client.query('BEGIN');
 const cls=await client.query('SELECT students FROM classes WHERE id=$1 AND school_id=$2 AND active=true FOR UPDATE',[u.class_id,u.school_id]);
 if(!cls.rowCount){await client.query('ROLLBACK');return res.sendStatus(403);}
 const student=await client.query('DELETE FROM students WHERE id=$1 AND class_id=$2 AND school_id=$3 RETURNING full_name',[id,u.class_id,u.school_id]);
 if(!student.rowCount){await client.query('ROLLBACK');return redirectMsg(res,'/teacher-panel','Ученик не найден в вашем классе.');}
 const counts=await client.query('UPDATE classes SET students=(SELECT COUNT(*)::int FROM students WHERE class_id=$1) WHERE id=$1 RETURNING students',[u.class_id]);
 await client.query('UPDATE schools SET students=(SELECT COALESCE(SUM(students),0)::int FROM classes WHERE school_id=$1 AND active=true) WHERE id=$1',[u.school_id]);
 await client.query('INSERT INTO student_history(school_id,class_id,old_count,new_count,changed_by) VALUES($1,$2,$3,$4,$5)',[u.school_id,u.class_id,Number(cls.rows[0].students)||0,counts.rows[0].students,u.id]);
 await client.query('COMMIT');
 await audit(u,'delete_student','students',id,{class_id:u.class_id});
 await notify({schoolId:u.school_id,title:'Список учеников обновлён',body:'Учитель удалил ученика из списка своего класса. Численность класса и школы пересчитана.'});
 return redirectMsg(res,'/teacher-panel','Ученик удалён из списка. Численность класса и школы обновлена; история сборов сохранена.');
 }catch(e){if(client)try{await client.query('ROLLBACK')}catch{};next(e)}finally{if(client)client.release();}});
app.post('/teacher/students/import',requireTeacher,(req,res,next)=>{rosterUpload.single('roster')(req,res,err=>{
 if(err)return redirectMsg(res,'/teacher-panel',err.code==='LIMIT_FILE_SIZE'?'Файл больше 3 МБ.':'Не удалось прочитать файл Excel.');
 next();
 });},async(req,res,next)=>{let client;try{
 const u=req.session.user;if(!req.file)return redirectMsg(res,'/teacher-panel','Выберите файл Excel формата .xlsx.');
 if(!String(req.file.originalname||'').toLowerCase().endsWith('.xlsx'))return redirectMsg(res,'/teacher-panel','Поддерживается книга Excel .xlsx.');
 const wb=new ExcelJS.Workbook();await wb.xlsx.load(req.file.buffer);const ws=wb.worksheets[0];
 if(!ws)return redirectMsg(res,'/teacher-panel','В файле нет листа с учениками.');
 if(ws.rowCount>501)return redirectMsg(res,'/teacher-panel','В одном файле можно загрузить не более 500 строк учеников.');
 const header=ws.getRow(1);let nameCol=0;header.eachCell((cell,col)=>{if(/фио|фамил|ученик|имя/i.test(String(cell.text||''))&&!nameCol)nameCol=col;});
 if(!nameCol)nameCol=1;const names=[],seen=new Set();let invalid=0,duplicates=0;
 for(let rowNo=2;rowNo<=ws.rowCount;rowNo++){
  const raw=String(ws.getRow(rowNo).getCell(nameCol).text||'').replace(/[\u0000-\u001f]/g,' ').replace(/\s+/g,' ').trim();
  if(!raw)continue;if(raw.length<3||raw.length>120){invalid++;continue;}
  const normalized=raw.toLocaleLowerCase('ru-RU');if(seen.has(normalized)){duplicates++;continue;}
  seen.add(normalized);names.push({fullName:raw,normalized});if(names.length>500)return redirectMsg(res,'/teacher-panel','В одном файле можно загрузить не более 500 учеников.');
 }
 if(!names.length)return redirectMsg(res,'/teacher-panel','Не найдено корректных ФИО. Проверьте столбец «ФИО ученика».');
 client=await pool.connect();await client.query('BEGIN');
 const cls=await client.query('SELECT students FROM classes WHERE id=$1 AND school_id=$2 AND active=true FOR UPDATE',[u.class_id,u.school_id]);
 if(!cls.rowCount){await client.query('ROLLBACK');return res.sendStatus(403);}
 let added=0;for(const n of names){const ins=await client.query('INSERT INTO students(school_id,class_id,full_name,normalized_name,created_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(class_id,normalized_name) DO NOTHING',[u.school_id,u.class_id,n.fullName,n.normalized,u.id]);added+=ins.rowCount;}
 const counts=await client.query('UPDATE classes SET students=(SELECT COUNT(*)::int FROM students WHERE class_id=$1) WHERE id=$1 RETURNING students',[u.class_id]);
 await client.query('UPDATE schools SET students=(SELECT COALESCE(SUM(students),0)::int FROM classes WHERE school_id=$1 AND active=true) WHERE id=$1',[u.school_id]);
 await client.query('INSERT INTO student_history(school_id,class_id,old_count,new_count,changed_by) VALUES($1,$2,$3,$4,$5)',[u.school_id,u.class_id,Number(cls.rows[0].students)||0,counts.rows[0].students,u.id]);
 const total=await client.query('SELECT COUNT(*)::int count FROM students WHERE class_id=$1 AND school_id=$2',[u.class_id,u.school_id]);
 await client.query('COMMIT');await audit(u,'import_students','students',u.class_id,{added,duplicates,invalid});
 await notify({schoolId:u.school_id,title:'Список учеников обновлён',body:'Учитель загрузил список учеников из Excel. Численность школы пересчитана.'});
 const skipped=duplicates+invalid+(names.length-added);
 redirectMsg(res,'/teacher-panel',`Загрузка завершена: добавлено ${added}, пропущено ${skipped}. Всего в списке класса: ${total.rows[0].count}.`);
 }catch(e){if(client)try{await client.query('ROLLBACK')}catch{};next(e)}finally{if(client)client.release();}});
app.get('/teacher/entries/new',requireTeacher,async(req,res,next)=>{try{
 const u=req.session.user;
 const [m,students,cls]=await Promise.all([
  query('SELECT code,name FROM materials WHERE enabled=true ORDER BY name'),
  query('SELECT id,full_name FROM students WHERE class_id=$1 AND school_id=$2 ORDER BY normalized_name,full_name',[u.class_id,u.school_id]),
  query('SELECT name FROM classes WHERE id=$1 AND school_id=$2 AND active=true',[u.class_id,u.school_id])
 ]);
 if(!cls.rowCount)return res.sendStatus(403);
 const requestedMaterial=String(req.query.material_code||'');
 const selectedMaterialCode=m.rows.some(x=>x.code===requestedMaterial)?requestedMaterial:null;
 res.render('teacher-entry-form',{title:'Новая запись',materials:m.rows,students:students.rows,className:cls.rows[0].name,selectedMaterialCode});
 }catch(e){next(e)}});
app.post('/teacher/entries',requireTeacher,async(req,res,next)=>{try{
 const u=req.session.user,q=Number(req.body.quantity),material=String(req.body.material_code||'');
 const recipient=String(req.body.recipient_type||'class');
 if(!Number.isFinite(q)||q<=0)return redirectMsg(res,'/teacher/entries/new','Укажите количество больше нуля.');
 if(!['class','student'].includes(recipient))return redirectMsg(res,'/teacher/entries/new','Выберите, кто сдал вторсырьё.');
 const valid=await query('SELECT code FROM materials WHERE code=$1 AND enabled=true',[material]);if(!valid.rowCount)return redirectMsg(res,'/teacher/entries/new','Выберите вид вторсырья.');
 let studentName=null;
 if(recipient==='student'){
  const student=await query('SELECT full_name FROM students WHERE id=$1 AND class_id=$2 AND school_id=$3',[req.body.student_id,u.class_id,u.school_id]);
  if(!student.rowCount)return redirectMsg(res,'/teacher/entries/new','Выберите ученика из списка своего класса.');
  studentName=student.rows[0].full_name;
 }
 const ins=await query("INSERT INTO collection_entries(school_id,class_id,material_code,quantity,period_month,note,created_by,certificate_type,student_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",[u.school_id,u.class_id,material,q,monthStart(req.body.period_month),String(req.body.note||'').slice(0,500)||null,u.id,recipient,studentName]);
 await query("INSERT INTO entry_history(entry_id,action,details,actor_id) VALUES($1,'created',$2,$3)",[ins.rows[0].id,JSON.stringify({quantity:q,material_code:material,recipient_type:recipient,student_name:studentName}),u.id]);
 await notify({schoolId:u.school_id,title:'Новая запись от учителя',body:recipient==='student'?('Ученик '+studentName+' сдал вторсырьё. Запись ожидает проверки.'):('Класс '+String(req.body.class_name||'')+' сдал вторсырьё. Запись ожидает проверки.')});
 await audit(u,'teacher_create_entry','collection_entries',ins.rows[0].id,{recipient_type:recipient,student_name:studentName});
 res.redirect('/teacher-panel?message='+encodeURIComponent('Запись отправлена на проверку.'));
 }catch(e){next(e)}});
app.get('/education-panel',requireAuth,async(req,res,next)=>{if(req.session.user.role!=='education_head')return res.status(403).render('error',{title:'Нет доступа',message:'Раздел доступен начальнику управления образования.'});try{
 const [schools,classes,approved,pending,teachers,schoolList,recent]=await Promise.all([
 query("SELECT COUNT(*)::int count FROM schools WHERE status='active'"),
 query("SELECT COUNT(*)::int count FROM classes WHERE active=true"),
 query("SELECT COALESCE(SUM(quantity),0)::numeric(14,2) total FROM collection_entries WHERE status='approved'"),
 query("SELECT COUNT(*)::int count FROM collection_entries WHERE status='pending'"),
 query("SELECT COUNT(*)::int count FROM users WHERE role='teacher' AND active=true"),
 query("SELECT s.id,s.name,s.locality,s.students,(SELECT COUNT(*)::int FROM classes c WHERE c.school_id=s.id AND c.active=true) class_count,(SELECT COALESCE(SUM(e.quantity),0)::numeric(14,2) FROM collection_entries e WHERE e.school_id=s.id AND e.status='approved') approved_kg FROM schools s WHERE s.status='active' ORDER BY s.name"),
 query("SELECT e.created_at,s.name school_name,c.name class_name,m.name material_name,e.quantity,e.status FROM collection_entries e JOIN schools s ON s.id=e.school_id JOIN materials m ON m.code=e.material_code LEFT JOIN classes c ON c.id=e.class_id ORDER BY e.created_at DESC LIMIT 15")
 ]);
 res.render('education-dashboard',{title:'Кабинет начальника управления образования',stats:{schools:schools.rows[0].count,classes:classes.rows[0].count,approved:approved.rows[0].total,pending:pending.rows[0].count,teachers:teachers.rows[0].count},schools:schoolList.rows,recent:recent.rows});
 }catch(e){next(e)}});
 
// Dashboard
app.get('/dashboard',requireAuth,async(req,res,next)=>{try{const u=req.session.user;if(u.role==='school')return res.redirect('/school-panel');if(u.role==='teacher')return res.redirect('/teacher-panel');if(u.role==='deputy')return res.redirect('/deputy-panel');if(u.role==='education_head')return res.redirect('/education-panel');if(!['admin','staff'].includes(u.role))return res.redirect('/');const [counts,entries,requests,feedback,tickets]=await Promise.all([query(`SELECT (SELECT COUNT(*) FROM schools WHERE status='active') schools,(SELECT COUNT(*) FROM collection_entries WHERE status='pending') pending,(SELECT COUNT(*) FROM feedback WHERE status='new') feedback,(SELECT COUNT(*) FROM support_tickets WHERE status='new') tickets`),query(`SELECT e.*,s.name school_name,m.name material_name,c.name class_name FROM collection_entries e JOIN schools s ON s.id=e.school_id JOIN materials m ON m.code=e.material_code LEFT JOIN classes c ON c.id=e.class_id ORDER BY e.created_at DESC LIMIT 12`),query(`SELECT cr.*,s.name school_name FROM class_requests cr JOIN schools s ON s.id=cr.school_id WHERE cr.status='pending' ORDER BY cr.created_at DESC LIMIT 8`),query(`SELECT * FROM feedback ORDER BY created_at DESC LIMIT 8`),query(`SELECT t.*,s.name school_name FROM support_tickets t JOIN schools s ON s.id=t.school_id ORDER BY t.created_at DESC LIMIT 8`)]);res.render('admin-dashboard',{title:'Панель администрации',counts:counts.rows[0],entries:entries.rows,requests:requests.rows,feedback:feedback.rows,tickets:tickets.rows});}catch(e){next(e)}});
app.get('/school-panel',requireSchool,async(req,res,next)=>{try{const sid=req.session.user.school_id;const [school,classes,entries,notifs,tickets,points,pointHistory,certificates,badges,avatarPoints,materials,rewards,rewardRequests]=await Promise.all([query('SELECT * FROM schools WHERE id=$1',[sid]),query('SELECT c.*,COUNT(st.id)::int AS roster_count FROM classes c LEFT JOIN students st ON st.class_id=c.id WHERE c.school_id=$1 AND c.active=true GROUP BY c.id ORDER BY c.name',[sid]),query(`SELECT e.*,m.name material_name,c.name class_name FROM collection_entries e JOIN materials m ON m.code=e.material_code LEFT JOIN classes c ON c.id=e.class_id WHERE e.school_id=$1 ORDER BY e.created_at DESC LIMIT 20`,[sid]),query('SELECT * FROM notifications WHERE school_id=$1 ORDER BY created_at DESC LIMIT 8',[sid]),query('SELECT * FROM support_tickets WHERE school_id=$1 ORDER BY created_at DESC LIMIT 5',[sid]),query('SELECT COALESCE(SUM(points),0)::numeric(14,2) total FROM point_ledger WHERE school_id=$1',[sid]),query('SELECT kind,points,reason,created_at FROM point_ledger WHERE school_id=$1 ORDER BY created_at DESC LIMIT 10',[sid]),query('SELECT * FROM certificates WHERE school_id=$1 ORDER BY created_at DESC LIMIT 30',[sid]),query('SELECT a.* FROM school_achievements sa JOIN eco_achievements a ON a.id=sa.achievement_id WHERE sa.school_id=$1 ORDER BY sa.earned_at DESC',[sid]),query('SELECT COALESCE(SUM(points),0) total FROM point_ledger WHERE school_id=$1',[sid]),query('SELECT code,name FROM materials WHERE enabled=true ORDER BY name'),query('SELECT * FROM eco_rewards WHERE active=true ORDER BY points_cost,title'),query('SELECT * FROM reward_requests WHERE school_id=$1 ORDER BY created_at DESC LIMIT 10',[sid])]);res.render('school-dashboard',{title:'Кабинет школы',school:school.rows[0],classes:classes.rows,materials:materials.rows,rewards:rewards.rows,rewardRequests:rewardRequests.rows,entries:entries.rows,notifications:notifs.rows,tickets:tickets.rows,points:points.rows[0].total,pointHistory:pointHistory.rows,certificates:certificates.rows,badges:badges.rows,avatarOptions:SCHOOL_AVATARS.filter(a=>Number(avatarPoints.rows[0].total)>=a.points),avatarPoints:Number(avatarPoints.rows[0].total)});}catch(e){next(e)}});
// School collection data
app.get('/entries/new',requireSchool,async(req,res,next)=>{try{const c=await query('SELECT * FROM classes WHERE school_id=$1 AND active=true ORDER BY name',[req.session.user.school_id]);const m=await query('SELECT * FROM materials WHERE enabled=true ORDER BY name');const requested=Number(req.query.class_id||0);const selectedClassId=c.rows.some(x=>Number(x.id)===requested)?requested:null;const requestedMaterial=String(req.query.material_code||'');const selectedMaterialCode=m.rows.some(x=>x.code===requestedMaterial)?requestedMaterial:null;res.render('entry-form',{title:'Новая запись',classes:c.rows,materials:m.rows,selectedClassId,selectedMaterialCode});}catch(e){next(e)}});
app.post('/entries',requireSchool,async(req,res,next)=>{try{const {class_id,material_code,quantity,period_month,note,certificate_type,student_name}=req.body;const q=Number(quantity);const certType=['auto','school','class','student'].includes(certificate_type)?certificate_type:'auto';const student=(student_name||'').trim();if(!material_code||!Number.isFinite(q)||q<=0) return redirectMsg(res,'/entries/new','Укажите вид вторсырья и положительное количество.');const validMaterial=await query('SELECT code FROM materials WHERE code=$1 AND enabled=true',[material_code]);if(!validMaterial.rowCount)return redirectMsg(res,'/entries/new','Доступны только бумага и пластик.');const cls=class_id?await query('SELECT id FROM classes WHERE id=$1 AND school_id=$2 AND active=true',[class_id,req.session.user.school_id]):{rowCount:1};if(!cls.rowCount)return redirectMsg(res,'/entries/new','Выбранный класс не найден.');if((certType==='class'||certType==='student')&&!class_id)return redirectMsg(res,'/entries/new','Для грамоты классу или ученику выберите класс.');if(certType==='student'&&!student)return redirectMsg(res,'/entries/new','Укажите имя ученика для персональной грамоты.');const r=await query(`INSERT INTO collection_entries(school_id,class_id,material_code,quantity,period_month,note,created_by,certificate_type,student_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,[req.session.user.school_id,class_id||null,material_code,q,monthStart(period_month),note||null,req.session.user.id,certType,student||null]);await query(`INSERT INTO entry_history(entry_id,action,details,actor_id) VALUES($1,'created',$2,$3)`,[r.rows[0].id,JSON.stringify({quantity:q,material_code,certificate_type:certType,student_name:student||null}),req.session.user.id]);await notify({schoolId:req.session.user.school_id,title:'Новая запись отправлена',body:'Запись добавлена в предварительную статистику и ожидает проверки.'});await audit(req.session.user,'create_entry','collection_entries',r.rows[0].id);res.redirect('/school-panel?message='+encodeURIComponent('Запись добавлена и ожидает проверки. После подтверждения грамота появится в кабинете.'));}catch(e){next(e)}});
app.post('/entries/:id/resubmit',requireSchool,async(req,res,next)=>{try{const {quantity,note}=req.body;const q=Number(quantity);if(!Number.isFinite(q)||q<=0)return redirectMsg(res,'/school-panel','Количество должно быть больше нуля.');const r=await query(`UPDATE collection_entries SET quantity=$1,note=$2,status='pending',review_comment=NULL,updated_at=NOW() WHERE id=$3 AND school_id=$4 AND status='correction' RETURNING id`,[q,note||null,req.params.id,req.session.user.school_id]);if(!r.rowCount)return redirectMsg(res,'/school-panel','Запись не найдена или не требует исправления.');await query(`INSERT INTO entry_history(entry_id,action,details,actor_id) VALUES($1,'resubmitted',$2,$3)`,[r.rows[0].id,JSON.stringify({quantity:q,note}),req.session.user.id]);await notify({schoolId:req.session.user.school_id,title:'Запись отправлена повторно',body:'Исправленная запись снова ожидает проверки.'});res.redirect('/school-panel?message='+encodeURIComponent('Исправленная запись отправлена.'));}catch(e){next(e)}});
app.post('/school/classes/request',requireSchool,async(req,res,next)=>{try{const {action,class_name}=req.body;if(!class_name||!['add','remove'].includes(action))return redirectMsg(res,'/school-panel','Заполните название класса.');await query('INSERT INTO class_requests(school_id,action,class_name) VALUES($1,$2,$3)',[req.session.user.school_id,action,class_name]);await notify({schoolId:req.session.user.school_id,title:'Запрос по классу отправлен',body:'Администрация рассмотрит ваш запрос.'});res.redirect('/school-panel?message='+encodeURIComponent('Запрос отправлен администрации.'));}catch(e){next(e)}});
app.post('/school/students',requireSchool,async(req,res,next)=>{try{const count=Math.max(0,parseInt(req.body.students,10));if(!Number.isInteger(count))return redirectMsg(res,'/school-panel','Введите корректное число учащихся.');const old=await query('SELECT students FROM schools WHERE id=$1',[req.session.user.school_id]);await query('INSERT INTO student_history(school_id,old_count,new_count,changed_by) VALUES($1,$2,$3,$4)',[req.session.user.school_id,old.rows[0].students,count,req.session.user.id]);await query('UPDATE schools SET students=$1 WHERE id=$2',[count,req.session.user.school_id]);res.redirect('/school-panel?message='+encodeURIComponent('Численность обновлена.'));}catch(e){next(e)}});
app.post('/school/classes/:id/students',requireSchool,async(req,res,next)=>{try{const count=Math.max(0,parseInt(req.body.students,10));const r=await query('SELECT students FROM classes WHERE id=$1 AND school_id=$2',[req.params.id,req.session.user.school_id]);if(!r.rowCount||!Number.isInteger(count))return redirectMsg(res,'/school-panel','Не удалось изменить численность класса.');await query('INSERT INTO student_history(school_id,class_id,old_count,new_count,changed_by) VALUES($1,$2,$3,$4,$5)',[req.session.user.school_id,req.params.id,r.rows[0].students,count,req.session.user.id]);await query('UPDATE classes SET students=$1 WHERE id=$2',[count,req.params.id]);res.redirect('/school-panel?message='+encodeURIComponent('Численность класса обновлена.'));}catch(e){next(e)}});
app.get('/school/materials/:code/qr.png',requireSchool,async(req,res,next)=>{try{
 const m=await query('SELECT code FROM materials WHERE code=$1 AND enabled=true',[req.params.code]);
 if(!m.rowCount)return res.sendStatus(404);
 const base=(process.env.APP_URL||`${req.protocol}://${req.get('host')}`).replace(/\/$/,'');
 const target=`${base}/entries/new?material_code=${encodeURIComponent(m.rows[0].code)}`;
 const png=await QRCode.toBuffer(target,{type:'png',width:360,margin:2,errorCorrectionLevel:'M'});
 res.setHeader('Content-Type','image/png');res.setHeader('Cache-Control','private, no-store');res.send(png);
}catch(e){next(e)}});
app.get('/school/classes/:id/qr.png',requireSchool,async(req,res,next)=>{try{
 const c=await query('SELECT id FROM classes WHERE id=$1 AND school_id=$2 AND active=true',[req.params.id,req.session.user.school_id]);
 if(!c.rowCount)return res.sendStatus(404);
 const base=(process.env.APP_URL||`${req.protocol}://${req.get('host')}`).replace(/\/$/,'');
 const target=`${base}/entries/new?class_id=${c.rows[0].id}`;
 const png=await QRCode.toBuffer(target,{type:'png',width:360,margin:2,errorCorrectionLevel:'M'});
 res.setHeader('Content-Type','image/png');res.setHeader('Cache-Control','private, no-store');res.send(png);
}catch(e){next(e)}});
app.get('/school/classes/:id/students/template.xlsx',requireSchool,async(req,res,next)=>{try{
 const c=await query('SELECT id,name FROM classes WHERE id=$1 AND school_id=$2 AND active=true',[req.params.id,req.session.user.school_id]);
 if(!c.rowCount)return res.sendStatus(404);
 const wb=new ExcelJS.Workbook(),ws=wb.addWorksheet('Ученики');
 ws.addRow(['ФИО ученика']);ws.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};ws.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF176B52'}};
 ws.getCell('A1').note='Заполните ФИО: одна строка — один ученик. Не добавляйте телефоны, адреса и даты рождения.';
 ws.columns=[{width:38}];ws.views=[{state:'frozen',ySplit:1}];ws.autoFilter='A1:A1';
 res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
 res.setHeader('Content-Disposition',`attachment; filename="shablon-klassa-${c.rows[0].id}.xlsx"`);
 await wb.xlsx.write(res);res.end();
}catch(e){next(e)}});
app.get('/school/classes/:id/students.xlsx',requireSchool,async(req,res,next)=>{try{
 const c=await query('SELECT id,name FROM classes WHERE id=$1 AND school_id=$2 AND active=true',[req.params.id,req.session.user.school_id]);
 if(!c.rowCount)return res.sendStatus(404);
 const r=await query('SELECT full_name FROM students WHERE class_id=$1 AND school_id=$2 ORDER BY normalized_name,full_name',[req.params.id,req.session.user.school_id]);
 const wb=new ExcelJS.Workbook(),ws=wb.addWorksheet('Ученики');
 ws.addRow(['ФИО ученика']);r.rows.forEach(x=>ws.addRow([x.full_name]));
 ws.getRow(1).font={bold:true};ws.columns=[{width:38}];ws.views=[{state:'frozen',ySplit:1}];ws.autoFilter={from:'A1',to:`A${Math.max(1,r.rowCount+1)}`};
 res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
 res.setHeader('Content-Disposition',`attachment; filename="ucheniki-klassa-${c.rows[0].id}.xlsx"`);
 await wb.xlsx.write(res);res.end();
}catch(e){next(e)}});
app.post('/school/classes/:id/students/import',requireSchool,(req,res,next)=>{rosterUpload.single('roster')(req,res,err=>{
 if(err)return redirectMsg(res,'/school-panel',err.code==='LIMIT_FILE_SIZE'?'Файл больше 3 МБ.':'Не удалось прочитать файл Excel.');
 next();
});},async(req,res,next)=>{let client;try{
 const classId=Number(req.params.id),schoolId=req.session.user.school_id;
 const c=await query('SELECT id,name FROM classes WHERE id=$1 AND school_id=$2 AND active=true',[classId,schoolId]);
 if(!c.rowCount)return res.sendStatus(404);
 if(!req.file)return redirectMsg(res,'/school-panel','Выберите файл Excel формата .xlsx.');
 if(!String(req.file.originalname||'').toLowerCase().endsWith('.xlsx'))return redirectMsg(res,'/school-panel','Поддерживается книга Excel .xlsx.');
 const wb=new ExcelJS.Workbook();await wb.xlsx.load(req.file.buffer);
 const ws=wb.worksheets[0];if(!ws)return redirectMsg(res,'/school-panel','В файле нет листа с учениками.');
 if(ws.rowCount>501)return redirectMsg(res,'/school-panel','В одном файле можно загрузить не более 500 строк учеников.');
 const header=ws.getRow(1);let nameCol=0;
 header.eachCell((cell,col)=>{if(/фио|фамил|ученик|имя/i.test(String(cell.text||''))&&!nameCol)nameCol=col;});
 if(!nameCol)nameCol=1;
 const names=[],seen=new Set();let invalid=0,duplicates=0;
 for(let rowNo=2;rowNo<=ws.rowCount;rowNo++){
  const raw=String(ws.getRow(rowNo).getCell(nameCol).text||'').replace(/[\u0000-\u001f]/g,' ').replace(/\s+/g,' ').trim();
  if(!raw)continue;
  if(raw.length<3||raw.length>120){invalid++;continue;}
  const normalized=raw.toLocaleLowerCase('ru-RU');
  if(seen.has(normalized)){duplicates++;continue;}
  seen.add(normalized);names.push({fullName:raw,normalized});
  if(names.length>500)return redirectMsg(res,'/school-panel','В одном файле можно загрузить не более 500 учеников.');
 }
 if(!names.length)return redirectMsg(res,'/school-panel','Не найдено ни одного корректного ФИО. Проверьте первый столбец и заголовок.');
 client=await pool.connect();await client.query('BEGIN');
 let added=0;
 for(const n of names){
  const r=await client.query('INSERT INTO students(school_id,class_id,full_name,normalized_name,created_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(class_id,normalized_name) DO NOTHING',[schoolId,classId,n.fullName,n.normalized,req.session.user.id]);
  added+=r.rowCount;
 }
 await client.query('UPDATE classes SET students=(SELECT COUNT(*)::int FROM students WHERE class_id=$1) WHERE id=$1',[classId]);
 await client.query('UPDATE schools SET students=(SELECT COALESCE(SUM(students),0)::int FROM classes WHERE school_id=$1 AND active=true) WHERE id=$1',[schoolId]);
 const rosterTotal=await client.query('SELECT COUNT(*)::int AS count FROM students WHERE class_id=$1',[classId]);
 await client.query('COMMIT');
 await audit(req.session.user,'import_students','students',classId,{added,duplicates,invalid});
 const skipped=duplicates+invalid+(names.length-added);
 res.redirect('/school-panel?message='+encodeURIComponent(`Класс ${c.rows[0].name}: добавлено ${added}, пропущено ${skipped}. Всего в списке: ${rosterTotal.rows[0].count}.`));
}catch(e){if(client)try{await client.query('ROLLBACK')}catch{};next(e)}finally{if(client)client.release();}});

app.post('/school/rewards/request',requireSchool,async(req,res,next)=>{let client;try{
 const schoolId=req.session.user.school_id,rewardId=Number(req.body.reward_id);
 if(!Number.isInteger(rewardId))return redirectMsg(res,'/school-panel','Выберите награду.');
 client=await pool.connect();await client.query('BEGIN');
 await client.query('SELECT id FROM schools WHERE id=$1 FOR UPDATE',[schoolId]);
 const reward=await client.query('SELECT id,title,points_cost FROM eco_rewards WHERE id=$1 AND active=true',[rewardId]);
 if(!reward.rowCount){await client.query('ROLLBACK');return redirectMsg(res,'/school-panel','Награда больше недоступна.');}
 const [balance,reserved]=await Promise.all([
  client.query('SELECT COALESCE(SUM(points),0)::numeric total FROM point_ledger WHERE school_id=$1',[schoolId]),
  client.query("SELECT COALESCE(SUM(points_cost),0)::numeric total FROM reward_requests WHERE school_id=$1 AND status='pending'",[schoolId])
 ]);
 const available=Number(balance.rows[0].total)-Number(reserved.rows[0].total);
 if(available<Number(reward.rows[0].points_cost)){await client.query('ROLLBACK');return redirectMsg(res,'/school-panel','Недостаточно свободных баллов. Учтены и уже отправленные заявки.');}
 await client.query('INSERT INTO reward_requests(school_id,reward_id,reward_title,points_cost) VALUES($1,$2,$3,$4)',[schoolId,rewardId,reward.rows[0].title,reward.rows[0].points_cost]);
 await client.query('COMMIT');
 await audit(req.session.user,'request_reward','reward_requests',rewardId,{title:reward.rows[0].title,cost:reward.rows[0].points_cost});
 res.redirect('/school-panel?message='+encodeURIComponent('Заявка на награду отправлена администрации. Баллы спишутся после подтверждения.'));
}catch(e){if(client)try{await client.query('ROLLBACK')}catch{};next(e)}finally{if(client)client.release();}});
app.post('/school/support',requireSchool,async(req,res,next)=>{try{await query('INSERT INTO support_tickets(school_id,user_id,subject,message) VALUES($1,$2,$3,$4)',[req.session.user.school_id,req.session.user.id,req.body.subject,req.body.message]);res.redirect('/school-panel?message='+encodeURIComponent('Обращение в поддержку отправлено.'));}catch(e){next(e)}});

// Удаление сбора: удаляем связанные начисления и грамоту, затем пересчитываем достижения.
app.post('/admin/entries/:id/delete',async(req,res,next)=>{
 const role=req.session.user?.role;
 if(!['admin','staff','deputy'].includes(role))return res.status(403).render('error',{title:'Нет доступа',message:'Недостаточно прав для удаления сбора.'});
 try{
  if(req.body.confirm!=='DELETE')return redirectMsg(res,role==='deputy'?'/deputy-panel':'/dashboard','Подтвердите удаление записи.');
  const scope=role==='deputy'?req.session.user.school_id:null;
  const deleted=await deleteCollectionEntry(req.params.id,scope);
  if(!deleted)return redirectMsg(res,role==='deputy'?'/deputy-panel':'/dashboard','Запись не найдена или относится к другой школе.');
  await audit(req.session.user,'delete_collection_entry','collection_entries',req.params.id,{school_id:deleted.schoolId});
  return redirectMsg(res,role==='deputy'?'/deputy-panel':'/dashboard','Запись сбора удалена, связанные баллы и грамота аннулированы.');
 }catch(e){next(e)}
});
app.post('/entries/:id/delete',requireSchool,async(req,res,next)=>{try{
 if(req.body.confirm!=='DELETE')return redirectMsg(res,'/school-panel','Подтвердите удаление записи.');
 const deleted=await deleteCollectionEntry(req.params.id,req.session.user.school_id);
 if(!deleted)return redirectMsg(res,'/school-panel','Запись не найдена.');
 await audit(req.session.user,'delete_collection_entry','collection_entries',req.params.id,{school_id:deleted.schoolId});
 redirectMsg(res,'/school-panel','Запись сбора удалена.');
}catch(e){next(e)}});
app.post('/teacher/entries/:id/delete',requireTeacher,async(req,res,next)=>{try{
 if(req.body.confirm!=='DELETE')return redirectMsg(res,'/teacher-panel','Подтвердите удаление записи.');
 const deleted=await deleteCollectionEntry(req.params.id,req.session.user.school_id,req.session.user.class_id);
 if(!deleted)return redirectMsg(res,'/teacher-panel','Запись не найдена или относится к другому классу.');
 await audit(req.session.user,'delete_collection_entry','collection_entries',req.params.id,{school_id:deleted.schoolId,class_id:req.session.user.class_id});
 redirectMsg(res,'/teacher-panel','Запись сбора удалена.');
}catch(e){next(e)}});
// Admin review and management
app.post('/admin/entries/:id/review',(req,res,next)=>{const role=req.session.user?.role;if(!['admin','staff','deputy'].includes(role))return res.status(403).render('error',{title:'Нет доступа',message:'Недостаточно прав для проверки записи.'});next();},async(req,res,next)=>{try{
 const {status,review_comment}=req.body;
 if(!['approved','correction'].includes(status))return redirectMsg(res,'/dashboard','Недопустимый статус.');
 const schoolScope=req.session.user.role==='deputy'?req.session.user.school_id:null;
 const r=await query('UPDATE collection_entries SET status=$1,review_comment=$2,reviewed_by=$3,updated_at=NOW() WHERE id=$4 AND ($5::bigint IS NULL OR school_id=$5) RETURNING school_id,material_code,quantity',[status,review_comment||null,req.session.user.id,req.params.id,schoolScope]);
 if(!r.rowCount)return redirectMsg(res,'/dashboard','Запись не найдена.');
 const schoolId=r.rows[0].school_id;
 const safe=async(label,work)=>{try{await work()}catch(error){console.error('Дополнительное действие после проверки сбора ('+label+') не выполнено:',error.message)}};
 if(status==='approved'){
  await safe('баллы',()=>query(`INSERT INTO point_ledger(school_id,entry_id,kind,points,rate_snapshot,reason,created_by)
   SELECT $1,$2,'collection',ROUND($3::numeric*pr.points_per_kg,2),pr.points_per_kg,'Начисление за подтверждённую сдачу: '||m.name,$4
   FROM point_rates pr JOIN materials m ON m.code=pr.material_code
   WHERE pr.material_code=$5 ON CONFLICT(entry_id) DO NOTHING`,[schoolId,req.params.id,r.rows[0].quantity,req.session.user.id,r.rows[0].material_code]));
  await safe('грамота',async()=>{
   const cert=await query(`INSERT INTO certificates(entry_id,school_id,certificate_type,recipient_name,school_name,class_name,material_name,quantity,unit,period_month)
    SELECT e.id,e.school_id,CASE WHEN e.certificate_type='auto' THEN CASE WHEN e.class_id IS NULL THEN 'school' ELSE 'class' END ELSE e.certificate_type END,
    CASE WHEN e.certificate_type='student' THEN e.student_name WHEN e.certificate_type='class' THEN COALESCE(c.name,'Класс') ELSE s.name END,
    s.name,c.name,m.name,e.quantity,m.unit,e.period_month
    FROM collection_entries e JOIN schools s ON s.id=e.school_id JOIN materials m ON m.code=e.material_code
    LEFT JOIN classes c ON c.id=e.class_id
    WHERE e.id=$1 AND e.status='approved' AND (e.certificate_type<>'student' OR NULLIF(BTRIM(e.student_name),'') IS NOT NULL)
    ON CONFLICT(entry_id) DO NOTHING RETURNING id,created_at`,[req.params.id]);
   if(cert.rowCount){const serial='ЭР-'+new Date(cert.rows[0].created_at).getFullYear()+'-'+String(cert.rows[0].id).padStart(6,'0');await query('UPDATE certificates SET serial_number=$1 WHERE id=$2',[serial,cert.rows[0].id]);}
  });
  await safe('достижения',()=>awardEligibleAchievements(schoolId));
 }
 await safe('история',()=>query('INSERT INTO entry_history(entry_id,action,details,actor_id) VALUES($1,$2,$3,$4)',[req.params.id,status,JSON.stringify({review_comment}),req.session.user.id]));
 await safe('уведомление',()=>notify({schoolId,title:status==='approved'?'Запись подтверждена':'Требуется исправление',body:review_comment||(status==='approved'?'Администрация подтвердила запись.':'Пожалуйста, исправьте запись и отправьте повторно.')}));
 await audit(req.session.user,'review_entry','collection_entries',req.params.id,{status});
 res.redirect((req.session.user.role==='deputy'?'/deputy-panel':'/dashboard')+'?message='+encodeURIComponent(status==='approved'?'Запись подтверждена.':'Запись возвращена на исправление.'));
}catch(e){next(e)}});
app.get('/admin/schools',requireAdmin,async(req,res,next)=>{try{const r=await query(`SELECT s.*,COUNT(DISTINCT u.id)::int users_count FROM schools s LEFT JOIN users u ON u.school_id=s.id GROUP BY s.id ORDER BY s.name`);res.render('admin-schools',{title:'Управление школами',schools:r.rows});}catch(e){next(e)}});
app.get('/admin/schools/new',requireAdmin,(req,res)=>res.render('school-form',{title:'Добавить школу'}));
app.post('/admin/schools',requireAdmin,async(req,res,next)=>{try{const {name,address,locality,director,contact,students}=req.body;if(!name)return redirectMsg(res,'/admin/schools/new','Название обязательно.');const r=await query(`INSERT INTO schools(name,address,locality,director,contact,students) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[name,address||null,locality||null,director||null,contact||null,Math.max(0,Number(students)||0)]);await audit(req.session.user,'create_school','schools',r.rows[0].id);res.redirect('/admin/schools?message='+encodeURIComponent('Школа добавлена. Создайте для неё учётную запись.'));}catch(e){next(e)}});
app.post('/admin/schools/:id/status',requireMainAdmin,async(req,res,next)=>{try{const status=req.body.status;if(!['active','paused','archived'].includes(status))return redirectMsg(res,'/admin/schools','Недопустимый статус.');await query('UPDATE schools SET status=$1 WHERE id=$2',[status,req.params.id]);await audit(req.session.user,'change_school_status','schools',req.params.id,{status});res.redirect('/admin/schools?message='+encodeURIComponent('Статус школы обновлён.'));}catch(e){next(e)}});
app.post('/admin/schools/:id/delete',requireMainAdmin,async(req,res,next)=>{try{if(req.body.confirm!=='DELETE')return redirectMsg(res,'/admin/schools','Для удаления требуется подтверждение.');await query('DELETE FROM schools WHERE id=$1',[req.params.id]);await audit(req.session.user,'delete_school','schools',req.params.id);res.redirect('/admin/schools?message='+encodeURIComponent('Школа и связанные данные удалены.'));}catch(e){next(e)}});
app.get('/admin/users',requireMainAdmin,async(req,res,next)=>{try{const r=await query("SELECT u.id,u.name,u.email,u.role,u.active,s.name school_name,c.name class_name FROM users u LEFT JOIN schools s ON s.id=u.school_id LEFT JOIN classes c ON c.id=u.class_id ORDER BY CASE u.role WHEN 'education_head' THEN 1 WHEN 'deputy' THEN 2 ELSE 3 END,u.name");res.render('admin-users',{title:'Управление пользователями',accounts:r.rows});}catch(e){next(e)}});
app.get('/admin/users/:id/edit',requireMainAdmin,async(req,res,next)=>{try{
 const u=await query("SELECT id,name,email,role,school_id,class_id,active FROM users WHERE id=$1",[req.params.id]);
 if(!u.rowCount||['admin','staff'].includes(u.rows[0].role)||Number(u.rows[0].id)===Number(req.session.user.id))return redirectMsg(res,'/admin/users','Эту учётную запись нельзя редактировать здесь.');
 const [schools,classes]=await Promise.all([query("SELECT id,name FROM schools WHERE status='active' ORDER BY name"),query("SELECT id,school_id,name FROM classes WHERE active=true ORDER BY school_id,name")]);
 res.render('user-edit',{title:'Редактирование аккаунта',account:u.rows[0],schools:schools.rows,classes:classes.rows,action:'/admin/users/'+u.rows[0].id+'/edit',deputyMode:false});
}catch(e){next(e)}});
app.post('/admin/users/:id/edit',requireMainAdmin,async(req,res,next)=>{try{
 const current=await query('SELECT id,role FROM users WHERE id=$1',[req.params.id]);
 if(!current.rowCount||['admin','staff'].includes(current.rows[0].role)||Number(current.rows[0].id)===Number(req.session.user.id))return redirectMsg(res,'/admin/users','Эту учётную запись нельзя редактировать здесь.');
 const name=String(req.body.name||'').trim(),email=String(req.body.email||'').trim().toLowerCase(),role=String(req.body.role||''),schoolId=req.body.school_id?Number(req.body.school_id):null,classId=req.body.class_id?Number(req.body.class_id):null,password=String(req.body.password||''),active=req.body.active==='on';
 if(name.length<3||name.length>120||!/^\S+@\S+\.\S+$/.test(email)||!['school','education_head','deputy','teacher'].includes(role)||(password&&password.length<10))return redirectMsg(res,'/admin/users/'+req.params.id+'/edit','Проверьте ФИО, почту, роль и пароль (не менее 10 символов).');
 if(['school','deputy','teacher'].includes(role)&&!schoolId)return redirectMsg(res,'/admin/users/'+req.params.id+'/edit','Для этой роли нужно выбрать школу.');
 if(role==='education_head'&&(schoolId||classId))return redirectMsg(res,'/admin/users/'+req.params.id+'/edit','Начальник управления не привязывается к школе или классу.');
 if(role!=='teacher'&&classId)return redirectMsg(res,'/admin/users/'+req.params.id+'/edit','Класс можно назначить только учителю.');
 if(schoolId){const school=await query("SELECT id FROM schools WHERE id=$1 AND status='active'",[schoolId]);if(!school.rowCount)return redirectMsg(res,'/admin/users/'+req.params.id+'/edit','Выбранная школа не найдена или неактивна.');}
 if(role==='teacher'){
  const cls=await query('SELECT id FROM classes WHERE id=$1 AND school_id=$2 AND active=true',[classId,schoolId]);
  if(!cls.rowCount)return redirectMsg(res,'/admin/users/'+req.params.id+'/edit','Выберите действующий класс этой школы.');
  if(active){const busy=await query("SELECT id FROM users WHERE role='teacher' AND active=true AND class_id=$1 AND id<>$2",[classId,req.params.id]);if(busy.rowCount)return redirectMsg(res,'/admin/users/'+req.params.id+'/edit','У этого класса уже есть активный учитель.');}
 }
 const hash=password?await bcrypt.hash(password,12):null;
 if(hash)await query('UPDATE users SET name=$1,email=$2,role=$3,school_id=$4,class_id=$5,active=$6,password_hash=$7 WHERE id=$8',[name,email,role,schoolId,role==='teacher'?classId:null,active,hash,req.params.id]);
 else await query('UPDATE users SET name=$1,email=$2,role=$3,school_id=$4,class_id=$5,active=$6 WHERE id=$7',[name,email,role,schoolId,role==='teacher'?classId:null,active,req.params.id]);
 try{await query('DELETE FROM "session" WHERE sess->\'user\'->>\'id\'=$1',[String(req.params.id)]);}catch{}
 await audit(req.session.user,'update_user','users',req.params.id,{role,school_id:schoolId,class_id:classId,active});
 redirectMsg(res,'/admin/users','Учётная запись обновлена. Пользователю нужно войти заново.');
}catch(e){if(e.code==='23505')return redirectMsg(res,'/admin/users','Такой адрес электронной почты уже используется.');next(e)}});
app.post('/admin/users/:id/delete',requireMainAdmin,async(req,res,next)=>{try{
 const target=await query('SELECT id,role,email FROM users WHERE id=$1',[req.params.id]);
 if(!target.rowCount||['admin','staff'].includes(target.rows[0].role)||Number(target.rows[0].id)===Number(req.session.user.id))return redirectMsg(res,'/admin/users','Эту учётную запись нельзя удалить.');
 if(req.body.confirm!=='DELETE')return redirectMsg(res,'/admin/users','Подтвердите удаление учётной записи.');
 await query('DELETE FROM users WHERE id=$1',[req.params.id]);
 try{await query('DELETE FROM "session" WHERE sess->\'user\'->>\'id\'=$1',[String(req.params.id)]);}catch{}
 await audit(req.session.user,'delete_user','users',req.params.id,{email:target.rows[0].email,role:target.rows[0].role});
 redirectMsg(res,'/admin/users','Учётная запись удалена.');
}catch(e){next(e)}});

app.get('/admin/users/new',requireMainAdmin,async(req,res,next)=>{try{const s=await query("SELECT id,name FROM schools WHERE status='active' ORDER BY name");res.render('user-form',{title:'Создать аккаунт',schools:s.rows});}catch(e){next(e)}});
app.post('/admin/users',requireMainAdmin,async(req,res,next)=>{try{
 const name=String(req.body.name||'').trim(),email=String(req.body.email||'').trim().toLowerCase(),password=String(req.body.password||''),role=String(req.body.role||''),schoolId=req.body.school_id?Number(req.body.school_id):null;
 if(!name||!email||password.length<10||!['education_head','deputy'].includes(role))return redirectMsg(res,'/admin/users/new','Заполните поля. Пароль — минимум 10 символов.');
 if(role==='deputy'&&!schoolId)return redirectMsg(res,'/admin/users/new','Для завуча обязательно выберите школу.');
 if(role==='education_head'&&schoolId)return redirectMsg(res,'/admin/users/new','Начальник управления не привязывается к школе.');
 if(schoolId){const school=await query("SELECT id FROM schools WHERE id=$1 AND status='active'",[schoolId]);if(!school.rowCount)return redirectMsg(res,'/admin/users/new','Выбранная школа не найдена или неактивна.');}
 const hash=await bcrypt.hash(password,12);
 await query("INSERT INTO users(name,email,password_hash,role,school_id) VALUES($1,$2,$3,$4,$5)",[name,email,hash,role,schoolId]);
 await audit(req.session.user,'create_user','users',null,{role,email,school_id:schoolId});
 res.redirect('/admin/users?message='+encodeURIComponent('Аккаунт создан.'));
 }catch(e){if(e.code==='23505')return redirectMsg(res,'/admin/users/new','Пользователь с таким адресом уже существует.');next(e)}});
app.get('/admin/teacher-requests',requireMainAdmin,async(req,res,next)=>{try{const r=await query("SELECT r.*,s.name school_name FROM teacher_registration_requests r JOIN schools s ON s.id=r.school_id WHERE r.status='pending' ORDER BY r.created_at");res.render('teacher-requests',{title:'Заявки учителей',requests:r.rows});}catch(e){next(e)}});
app.post('/admin/teacher-requests/:id',requireMainAdmin,async(req,res,next)=>{try{await reviewTeacherRequest(req,res,req.params.id,null);}catch(e){next(e)}});
app.get('/admin/class-requests',requireAdmin,async(req,res,next)=>{try{const r=await query('SELECT cr.*,s.name school_name FROM class_requests cr JOIN schools s ON s.id=cr.school_id ORDER BY cr.created_at DESC');res.render('class-requests',{title:'Запросы классов',requests:r.rows});}catch(e){next(e)}});
app.post('/admin/class-requests/:id',requireAdmin,async(req,res,next)=>{try{const status=req.body.status;const r=await query('UPDATE class_requests SET status=$1,reviewed_by=$2 WHERE id=$3 AND status=\'pending\' RETURNING *',[status,req.session.user.id,req.params.id]);if(r.rowCount&&status==='approved'){const x=r.rows[0];if(x.action==='add')await query('INSERT INTO classes(school_id,name) VALUES($1,$2) ON CONFLICT(school_id,name) DO UPDATE SET active=true',[x.school_id,x.class_name]);else await query('UPDATE classes SET active=false WHERE school_id=$1 AND name=$2',[x.school_id,x.class_name]);}res.redirect('/admin/class-requests');}catch(e){next(e)}});
app.get('/admin/news',requireAdmin,async(req,res,next)=>{try{const r=await query('SELECT n.*,s.name school_name FROM news n LEFT JOIN schools s ON s.id=n.school_id ORDER BY n.created_at DESC');res.render('admin-news',{title:'Новости и мероприятия',items:r.rows});}catch(e){next(e)}});
app.post('/admin/news',requireAdmin,async(req,res,next)=>{try{await query("INSERT INTO news(title,body,category,status,created_by,event_date) VALUES($1,$2,$3,'published',$4,$5)",[req.body.title,req.body.body,req.body.category||'news',req.session.user.id,req.body.event_date||null]);res.redirect('/admin/news?message='+encodeURIComponent('Материал опубликован.'));}catch(e){next(e)}});
app.post('/admin/news/:id/status',requireAdmin,async(req,res,next)=>{try{await query('UPDATE news SET status=$1 WHERE id=$2',[req.body.status,req.params.id]);res.redirect('/admin/news');}catch(e){next(e)}});
app.get('/admin/inbox',requireAdmin,async(req,res,next)=>{try{const [f,t]=await Promise.all([query('SELECT * FROM feedback ORDER BY created_at DESC'),query('SELECT t.*,s.name school_name FROM support_tickets t JOIN schools s ON s.id=t.school_id ORDER BY t.created_at DESC')]);res.render('inbox',{title:'Обращения',feedback:f.rows,tickets:t.rows});}catch(e){next(e)}});
app.post('/admin/feedback/:id/status',requireAdmin,async(req,res,next)=>{try{await query('UPDATE feedback SET status=$1 WHERE id=$2',[req.body.status,req.params.id]);res.redirect('/admin/inbox');}catch(e){next(e)}});
app.post('/admin/tickets/:id/reply',requireAdmin,async(req,res,next)=>{try{await query("UPDATE support_tickets SET admin_reply=$1,status='answered',updated_at=NOW() WHERE id=$2 RETURNING school_id",[req.body.reply,req.params.id]);const r=await query('SELECT school_id FROM support_tickets WHERE id=$1',[req.params.id]);if(r.rowCount)await notify({schoolId:r.rows[0].school_id,title:'Ответ технической поддержки',body:'На ваше обращение поступил ответ.'});res.redirect('/admin/inbox');}catch(e){next(e)}});
app.get('/notifications',requireAuth,async(req,res,next)=>{try{const u=req.session.user;const r=await query('SELECT * FROM notifications WHERE user_id=$1 OR (user_id IS NULL AND ($2::bigint IS NOT NULL AND school_id=$2)) ORDER BY created_at DESC LIMIT 100',[u.id,u.school_id]);await query('UPDATE notifications SET read_at=NOW() WHERE user_id=$1 OR (user_id IS NULL AND school_id=$2)',[u.id,u.school_id]);res.render('notifications',{title:'Уведомления',items:r.rows});}catch(e){next(e)}});

// Скачать грамоту: праздничный PDF в фирменном стиле ЭкоШкола Ошмяны.
app.get('/certificates/:id/pdf',requireAuth,async(req,res,next)=>{
  try{
    const u=req.session.user;
    const params=[req.params.id];
    let sql='SELECT * FROM certificates WHERE id=$1';
    if(u.role==='school'||u.role==='deputy'){sql+=' AND school_id=$2';params.push(u.school_id);}else if(u.role==='teacher'){sql+=' AND 1=0';}
    const r=await query(sql,params);
    if(!r.rowCount)return res.status(404).render('error',{title:'Грамота не найдена',message:'Грамота не найдена или у вас нет доступа.'});
    const c=r.rows[0];
    const doc=new PDFDocument({size:'A4',layout:'landscape',margin:0,info:{Title:'Грамота ЭкоШкола Ошмяны',Author:'ЭкоШкола Ошмяны',Subject:'Награда за вклад в экологию'}});
    res.setHeader('Content-Type','application/pdf');
    res.setHeader('Content-Disposition',`inline; filename="ekoshkola-oshmyany-certificate-${c.id}.pdf"`);
    res.setHeader('Cache-Control','private, no-store');
    doc.pipe(res);

    // Встраиваемый шрифт с поддержкой кириллицы — без подмены на Helvetica.
    const font=__dirname + '/../public/fonts/DejaVuSans.ttf';
    doc.registerFont('Eco',font);
    const W=doc.page.width,H=doc.page.height;
    const dark='#082F27',green='#087B58',mint='#B8F2D0',gold='#D6AD55',cream='#FFFDF4',ink='#173D32',muted='#55766B';

    // Глубокий природный фон и светлая наградная область.
    doc.rect(0,0,W,H).fill(dark);
    doc.save();
    doc.roundedRect(25,25,W-50,H-50,18).fill(cream);
    doc.restore();
    doc.roundedRect(25,25,W-50,H-50,18).lineWidth(5).stroke(gold);
    doc.roundedRect(36,36,W-72,H-72,13).lineWidth(1.5).stroke(green);

    // Декоративные листья по углам.
    function leaf(x,y,angle,color){
      doc.save();
      doc.translate(x,y);
      doc.rotate(angle);
      doc.ellipse(0,0,8,22).fill(color);
      doc.moveTo(0,-17).lineTo(0,17).lineWidth(1).stroke(dark);
      doc.restore();
    }
    [[63,66,-35,mint],[83,83,28,gold],[W-63,66,35,mint],[W-83,83,-28,gold],
     [63,H-66,35,gold],[83,H-83,-28,mint],[W-63,H-66,-35,gold],[W-83,H-83,28,mint]]
      .forEach(a=>leaf(...a));

    // Верхняя плашка бренда.
    doc.roundedRect(W/2-115,51,230,31,15).fill(dark);
    doc.font('Eco').fontSize(11).fillColor(mint).text('Э К О Ш К О Л А   О Ш М Я Н Ы',W/2-105,61,{width:210,align:'center',characterSpacing:1.2});
    doc.font('Eco').fontSize(32).fillColor(green).text('ГРАМОТА',0,105,{width:W,align:'center',characterSpacing:3});
    doc.fontSize(11).fillColor(muted).text('НАГРАЖДАЕТСЯ',0,151,{width:W,align:'center',characterSpacing:2});

    // Имя получателя — главный акцент.
    doc.moveTo(155,183).lineTo(W-155,183).lineWidth(1.4).stroke(gold);
    const recipient=String(c.recipient_name||c.school_name||'Участник экологической акции');
    doc.font('Eco').fontSize(recipient.length>42?20:27).fillColor(dark).text(recipient,85,199,{width:W-170,align:'center',lineBreak:true});
    doc.moveTo(155,246).lineTo(W-155,246).lineWidth(1.4).stroke(gold);

    const reason=c.certificate_type==='student'
      ?'за личный вклад в сохранение природы и ответственное отношение к окружающей среде'
      :c.certificate_type==='class'
        ?'за активное участие в экологических инициативах и дружную командную работу'
        :'за значительный вклад в развитие экологической культуры и заботу о природе родного края';
    doc.font('Eco').fontSize(12).fillColor(ink).text(reason,105,263,{width:W-210,align:'center',lineGap:5});

    // Показатель достижения в отдельной наградной плашке.
    doc.roundedRect(W/2-185,319,370,76,13).fill(dark);
    doc.fontSize(10).fillColor(mint).text('СОБРАНО И ПЕРЕДАНО НА ПЕРЕРАБОТКУ',W/2-170,331,{width:340,align:'center',characterSpacing:.6});
    const amount=`${Number(c.quantity).toLocaleString('ru-RU',{maximumFractionDigits:2})} ${c.unit||''}`;
    doc.fontSize(25).fillColor('#F4D98C').text(amount,W/2-170,350,{width:340,align:'center'});

    const detail=[c.material_name,c.school_name,c.class_name].filter(Boolean).join('  •  ');
    doc.fontSize(10).fillColor(muted).text(detail,70,410,{width:W-140,align:'center'});
    const period=new Date(c.period_month);
    doc.fontSize(10).fillColor(muted).text(`Отчётный период: ${period.toLocaleDateString('ru-RU',{month:'long',year:'numeric'})}`,70,432,{width:W-140,align:'center'});

    // Подписи и номер грамоты.
    const signY=H-105;
    doc.moveTo(105,signY).lineTo(285,signY).lineWidth(1).stroke(green);
    doc.moveTo(W-285,signY).lineTo(W-105,signY).stroke(green);
    doc.fontSize(9).fillColor(muted).text('Представитель школы',105,signY+8,{width:180,align:'center'});
    doc.text('ЭкоШкола Ошмяны',W-285,signY+8,{width:180,align:'center'});
    doc.fontSize(8).fillColor(muted).text(`№ ${c.serial_number||('ЭШО-'+c.id)}     •     ${new Date(c.created_at).toLocaleDateString('ru-RU')}`,0,H-48,{width:W,align:'center'});
    doc.end();
  }catch(e){next(e)}
});

// Reports: current totals, downloadable PDF and Excel exports
app.get('/reports',requireAuth,async(req,res,next)=>{try{const sid=req.session.user.role==='school'?req.session.user.school_id:null;const monthInput=/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(String(req.query.month||''))?String(req.query.month):new Date().toISOString().slice(0,7);const period=monthStart(monthInput);const r=await query(`SELECT s.id,s.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) total FROM schools s LEFT JOIN collection_entries e ON e.school_id=s.id AND e.status='approved' AND e.period_month=$2 WHERE ($1::bigint IS NULL OR s.id=$1) GROUP BY s.id ORDER BY s.name`,[sid,period]);res.render('reports',{title:'Отчёты',rows:r.rows,month:monthInput});}catch(e){next(e)}});
app.get('/reports/pdf/:schoolId',requireAuth,async(req,res,next)=>{try{const sid=req.session.user.role==='school'?req.session.user.school_id:Number(req.params.schoolId);if(req.session.user.role==='school'&&sid!==req.session.user.school_id)return res.sendStatus(403);const monthInput=/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(String(req.query.month||''))?String(req.query.month):new Date().toISOString().slice(0,7);const period=monthStart(monthInput);const s=await query('SELECT * FROM schools WHERE id=$1',[sid]);if(!s.rowCount)return res.sendStatus(404);const data=await query(`SELECT m.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) total FROM materials m LEFT JOIN collection_entries e ON e.material_code=m.code AND e.school_id=$1 AND e.status='approved' AND e.period_month=$2 GROUP BY m.code,m.name ORDER BY m.name`,[sid,period]);const doc=new PDFDocument({margin:50});res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition',`attachment; filename="otchet-shkoly-ekorayon-${sid}-${monthInput}.pdf"`);doc.pipe(res);doc.font(__dirname + '/../public/fonts/DejaVuSans.ttf');doc.fontSize(18).text('ЭкоШкола Ошмяны — ОТЧЁТ ШКОЛЫ',{align:'center'});doc.moveDown();doc.fontSize(12).text(`Школа: ${s.rows[0].name}`);doc.text(`Адрес: ${s.rows[0].address||'—'}`);doc.text(`Отчётный месяц: ${monthInput}`);doc.text(`Дата формирования: ${new Date().toLocaleDateString('ru-RU')}`);doc.moveDown().text('Подтверждённый сбор вторсырья (кг):');data.rows.forEach(x=>doc.text(`${x.name}: ${x.total} кг`));doc.moveDown().fontSize(11).text(`Директор: ${s.rows[0].director||'____________________'}`);doc.text('Ответственный: ____________________');doc.text('Подпись: ____________________      Печать: ____________________');doc.end();}catch(e){next(e)}});
app.get('/reports/excel',requireAuth,async(req,res,next)=>{try{const sid=req.session.user.role==='school'?req.session.user.school_id:null;const monthInput=/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(String(req.query.month||''))?String(req.query.month):new Date().toISOString().slice(0,7);const period=monthStart(monthInput);const r=await query(`SELECT s.name school,c.name class,m.name material,e.quantity,e.period_month,e.status,e.created_at FROM collection_entries e JOIN schools s ON s.id=e.school_id JOIN materials m ON m.code=e.material_code LEFT JOIN classes c ON c.id=e.class_id WHERE ($1::bigint IS NULL OR s.id=$1) AND e.period_month=$2 ORDER BY e.created_at DESC`,[sid,period]);const wb=new ExcelJS.Workbook();const ws=wb.addWorksheet('Сбор вторсырья');ws.addRow(['Школа','Класс / общий сбор','Вторсырьё','Количество, кг','Период','Статус','Дата записи']);r.rows.forEach(x=>ws.addRow([x.school,x.class||'Общий сбор',x.material,Number(x.quantity),x.period_month,x.status,x.created_at]));ws.getRow(1).font={bold:true};ws.columns.forEach(c=>c.width=22);res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.setHeader('Content-Disposition',`attachment; filename="statistika-ekorayon-${monthInput}.xlsx"`);await wb.xlsx.write(res);res.end();}catch(e){next(e)}});
app.get('/admin/backup.xlsx',requireMainAdmin,async(req,res,next)=>{try{
 const [schools,classes,students,entries,newsRows,missions,ledger,confirmations,rewardRequests]=await Promise.all([
  query('SELECT id,name,locality,status,students,created_at FROM schools ORDER BY name'),
  query('SELECT c.id,s.name school,c.name class,c.students,c.active FROM classes c JOIN schools s ON s.id=c.school_id ORDER BY s.name,c.name'),
  query('SELECT s.name school,c.name class,st.full_name FROM students st JOIN schools s ON s.id=st.school_id JOIN classes c ON c.id=st.class_id ORDER BY s.name,c.name,st.normalized_name'),
  query('SELECT s.name school,c.name class,m.name material,e.quantity,e.period_month,e.status,e.created_at FROM collection_entries e JOIN schools s ON s.id=e.school_id JOIN materials m ON m.code=e.material_code LEFT JOIN classes c ON c.id=e.class_id ORDER BY e.created_at DESC'),
  query('SELECT title,category,status,event_date,created_at FROM news ORDER BY created_at DESC'),
  query('SELECT title_ru,description_ru,points,starts_on,ends_on,active FROM eco_missions ORDER BY starts_on DESC'),
  query('SELECT s.name school,l.kind,l.points,l.reason,l.created_at FROM point_ledger l JOIN schools s ON s.id=l.school_id ORDER BY l.created_at DESC'),
  query('SELECT s.name school,m.name material,rc.period_month,rc.confirmed_quantity,rc.recycler_name,rc.note,rc.updated_at FROM recycler_confirmations rc JOIN schools s ON s.id=rc.school_id JOIN materials m ON m.code=rc.material_code ORDER BY rc.period_month DESC,s.name,m.name'),
  query('SELECT s.name school,rr.reward_title,rr.points_cost,rr.status,rr.created_at FROM reward_requests rr JOIN schools s ON s.id=rr.school_id ORDER BY rr.created_at DESC')
 ]);
 const wb=new ExcelJS.Workbook();wb.creator='ЭкоШкола Ошмяны';wb.created=new Date();
 const add=(name,headers,rows,values)=>{const ws=wb.addWorksheet(name);ws.addRow(headers);rows.forEach(x=>ws.addRow(values(x)));ws.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};ws.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF176B52'}};ws.views=[{state:'frozen',ySplit:1}];ws.autoFilter={from:'A1',to:`${String.fromCharCode(64+headers.length)}${Math.max(1,rows.length+1)}`};ws.columns=headers.map(h=>({width:Math.min(34,Math.max(16,String(h).length+5))}));return ws;};
 add('Школы',['ID','Школа','Населённый пункт','Статус','Учеников','Создана'],schools.rows,x=>[x.id,x.name,x.locality,x.status,x.students,x.created_at]);
 add('Классы',['ID','Школа','Класс','Учеников','Активен'],classes.rows,x=>[x.id,x.school,x.class,x.students,x.active?'Да':'Нет']);
 add('Ученики',['Школа','Класс','ФИО ученика'],students.rows,x=>[x.school,x.class,x.full_name]);
 add('Сбор вторсырья',['Школа','Класс','Материал','Количество, кг','Месяц','Статус','Дата записи'],entries.rows,x=>[x.school,x.class||'Общий сбор',x.material,Number(x.quantity),x.period_month,x.status,x.created_at]);
 add('Новости',['Заголовок','Категория','Статус','Дата события','Создана'],newsRows.rows,x=>[x.title,x.category,x.status,x.event_date,x.created_at]);
 add('Эко-задания',['Задание','Описание','Баллы','Начало','Окончание','Активно'],missions.rows,x=>[x.title_ru,x.description_ru,x.points,x.starts_on,x.ends_on,x.active?'Да':'Нет']);
 add('Баллы',['Школа','Тип','Баллы','Основание','Дата'],ledger.rows,x=>[x.school,x.kind,Number(x.points),x.reason,x.created_at]);
 add('Сверка переработчика',['Школа','Материал','Месяц','Фактический вес, кг','Переработчик','Комментарий','Обновлено'],confirmations.rows,x=>[x.school,x.material,x.period_month,Number(x.confirmed_quantity),x.recycler_name,x.note,x.updated_at]);
 add('Заявки на награды',['Школа','Награда','Стоимость, баллов','Статус','Дата'],rewardRequests.rows,x=>[x.school,x.reward_title,x.points_cost,x.status,x.created_at]);
 await audit(req.session.user,'download_backup','database',null,{schools:schools.rowCount,classes:classes.rowCount,students:students.rowCount,entries:entries.rowCount,recyclerConfirmations:confirmations.rowCount,rewardRequests:rewardRequests.rowCount});
 const stamp=new Date().toISOString().slice(0,10);
 res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
 res.setHeader('Content-Disposition',`attachment; filename="ekoshkola-oshmyany-backup-${stamp}.xlsx"`);
 await wb.xlsx.write(res);res.end();
}catch(e){next(e)}});
app.get('/admin/reconciliation',requireAdmin,async(req,res,next)=>{try{
 const monthInput=/^\d{4}-(0[1-9]|1[0-2])$/.test(String(req.query.month||''))?String(req.query.month):new Date().toISOString().slice(0,7);
 const period=monthStart(monthInput);
 const [schools,materials,rows]=await Promise.all([
  query("SELECT id,name FROM schools WHERE status='active' ORDER BY name"),
  query('SELECT code,name FROM materials ORDER BY name'),
  query(`SELECT s.id school_id,s.name school_name,m.code material_code,m.name material_name,
   COALESCE(SUM(e.quantity),0)::numeric(14,2) registered_kg,
   rc.confirmed_quantity,rc.recycler_name,rc.note,rc.updated_at
   FROM schools s CROSS JOIN materials m
   LEFT JOIN collection_entries e ON e.school_id=s.id AND e.material_code=m.code AND e.period_month=$1 AND e.status='approved'
   LEFT JOIN recycler_confirmations rc ON rc.school_id=s.id AND rc.material_code=m.code AND rc.period_month=$1
   WHERE s.status='active'
   GROUP BY s.id,m.code,rc.id
   HAVING COALESCE(SUM(e.quantity),0)>0 OR rc.id IS NOT NULL
   ORDER BY s.name,m.name`,[period])
 ]);
 res.render('reconciliation',{title:'Сверка с переработчиком',schools:schools.rows,materials:materials.rows,rows:rows.rows,month:monthInput});
}catch(e){next(e)}});
app.post('/admin/reconciliation',requireAdmin,async(req,res,next)=>{try{
 const schoolId=Number(req.body.school_id),materialCode=String(req.body.material_code||''),monthInput=String(req.body.period_month||''),quantity=Number(req.body.confirmed_quantity),recycler=String(req.body.recycler_name||'').trim(),note=String(req.body.note||'').trim();
 if(!Number.isInteger(schoolId)||!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthInput)||!materialCode||!Number.isFinite(quantity)||quantity<0||quantity>100000000||recycler.length<2||recycler.length>160||note.length>500)return redirectMsg(res,'/admin/reconciliation','Проверьте школу, месяц, материал, вес и название переработчика.');
 const school=await query("SELECT id FROM schools WHERE id=$1 AND status='active'",[schoolId]);
 const material=await query('SELECT code FROM materials WHERE code=$1 AND enabled=true',[materialCode]);
 if(!school.rowCount||!material.rowCount)return redirectMsg(res,'/admin/reconciliation','Школа или материал не найдены.');
 const period=monthStart(monthInput);
 await query(`INSERT INTO recycler_confirmations(school_id,material_code,period_month,confirmed_quantity,recycler_name,note,created_by)
 VALUES($1,$2,$3,$4,$5,$6,$7)
 ON CONFLICT(school_id,material_code,period_month) DO UPDATE SET
 confirmed_quantity=EXCLUDED.confirmed_quantity,recycler_name=EXCLUDED.recycler_name,note=EXCLUDED.note,created_by=EXCLUDED.created_by,updated_at=NOW()`,
 [schoolId,materialCode,period,quantity,recycler,note||null,req.session.user.id]);
 await audit(req.session.user,'save_recycler_confirmation','recycler_confirmations',schoolId,{materialCode,period,quantity,recycler});
 res.redirect('/admin/reconciliation?month='+encodeURIComponent(monthInput)+'&message='+encodeURIComponent('Фактический вес сохранён. Сверьте расхождение в таблице.'));
}catch(e){next(e)}});
app.get('/admin/rewards',requireAdmin,async(req,res,next)=>{try{
 const [requests,rewards]=await Promise.all([
  query(`SELECT rr.*,s.name school_name,u.name reviewer FROM reward_requests rr JOIN schools s ON s.id=rr.school_id LEFT JOIN users u ON u.id=rr.reviewed_by ORDER BY CASE WHEN rr.status='pending' THEN 0 ELSE 1 END,rr.created_at DESC LIMIT 100`),
  query('SELECT * FROM eco_rewards ORDER BY points_cost,title')
 ]);
 res.render('admin-rewards',{title:'Награды и заявки',requests:requests.rows,rewards:rewards.rows});
}catch(e){next(e)}});

app.post('/admin/rewards',requireMainAdmin,async(req,res,next)=>{try{
 const title=String(req.body.title||'').trim(),description=String(req.body.description||'').trim(),points=Number(req.body.points_cost);
 if(title.length<2||title.length>120||description.length<5||description.length>600||!Number.isInteger(points)||points<1||points>1000000)return redirectMsg(res,'/admin/rewards','Проверьте название, описание и стоимость (от 1 до 1 000 000 баллов).');
 const code='gift-'+Date.now();
 await query('INSERT INTO eco_rewards(code,title,description,points_cost,active) VALUES($1,$2,$3,$4,true)',[code,title,description,points]);
 await audit(req.session.user,'create_reward','eco_rewards',null,{title,points_cost:points});
 res.redirect('/admin/rewards?message='+encodeURIComponent('Приз добавлен в каталог.'));
}catch(e){next(e)}});
app.post('/admin/rewards/:id/edit',requireMainAdmin,async(req,res,next)=>{try{
 const title=String(req.body.title||'').trim(),description=String(req.body.description||'').trim(),points=Number(req.body.points_cost);
 if(title.length<2||title.length>120||description.length<5||description.length>600||!Number.isInteger(points)||points<1||points>1000000)return redirectMsg(res,'/admin/rewards','Проверьте название, описание и стоимость (от 1 до 1 000 000 баллов).');
 const r=await query('UPDATE eco_rewards SET title=$1,description=$2,points_cost=$3 WHERE id=$4 RETURNING id',[title,description,points,req.params.id]);
 if(!r.rowCount)return redirectMsg(res,'/admin/rewards','Приз не найден.');
 await audit(req.session.user,'edit_reward','eco_rewards',req.params.id,{title,points_cost:points});
 res.redirect('/admin/rewards?message='+encodeURIComponent('Данные приза обновлены.'));
}catch(e){next(e)}});
app.post('/admin/rewards/:id/status',requireMainAdmin,async(req,res,next)=>{try{
 const active=req.body.active==='true';
 const r=await query('UPDATE eco_rewards SET active=$1 WHERE id=$2 RETURNING id',[active,req.params.id]);
 if(!r.rowCount)return redirectMsg(res,'/admin/rewards','Приз не найден.');
 await audit(req.session.user,'change_reward_visibility','eco_rewards',req.params.id,{active});
 res.redirect('/admin/rewards?message='+encodeURIComponent(active?'Приз опубликован.':'Приз скрыт из каталога.'));
}catch(e){next(e)}});
app.post('/admin/rewards/:id/review',requireAdmin,async(req,res,next)=>{let client;try{
 const status=String(req.body.status||'');if(!['approved','rejected'].includes(status))return redirectMsg(res,'/admin/rewards','Недопустимое решение.');
 client=await pool.connect();await client.query('BEGIN');
 const rr=await client.query("SELECT * FROM reward_requests WHERE id=$1 FOR UPDATE",[req.params.id]);
 if(!rr.rowCount||rr.rows[0].status!=='pending'){await client.query('ROLLBACK');return redirectMsg(res,'/admin/rewards','Заявка уже обработана или не найдена.');}
 const item=rr.rows[0];
 if(status==='approved'){
  await client.query('SELECT id FROM schools WHERE id=$1 FOR UPDATE',[item.school_id]);
  const [balance,reserved]=await Promise.all([
   client.query('SELECT COALESCE(SUM(points),0)::numeric total FROM point_ledger WHERE school_id=$1',[item.school_id]),
   client.query("SELECT COALESCE(SUM(points_cost),0)::numeric total FROM reward_requests WHERE school_id=$1 AND status='pending' AND id<>$2",[item.school_id,item.id])
  ]);
  if(Number(balance.rows[0].total)-Number(reserved.rows[0].total)<Number(item.points_cost)){await client.query('ROLLBACK');return redirectMsg(res,'/admin/rewards','Недостаточно баллов для подтверждения. Заявка оставлена ожидающей.');}
  await client.query("INSERT INTO point_ledger(school_id,kind,points,reason,created_by) VALUES($1,'adjustment',$2,$3,$4)",[item.school_id,-Number(item.points_cost),'Обмен баллов на награду: '+item.reward_title,req.session.user.id]);
 }
 await client.query('UPDATE reward_requests SET status=$1,reviewed_by=$2,reviewed_at=NOW() WHERE id=$3',[status,req.session.user.id,item.id]);
 await client.query('COMMIT');
 await notify({schoolId:item.school_id,title:status==='approved'?'Заявка на награду подтверждена':'Заявка на награду отклонена',body:status==='approved'?'Администрация подтвердила выдачу награды «'+item.reward_title+'». Баллы списаны.':'Администрация отклонила заявку на награду «'+item.reward_title+'».'});
 await audit(req.session.user,'review_reward_request','reward_requests',item.id,{status});
 res.redirect('/admin/rewards?message='+encodeURIComponent('Решение по заявке сохранено.'));
}catch(e){if(client)try{await client.query('ROLLBACK')}catch{};next(e)}finally{if(client)client.release();}});
app.get('/admin/points',requireAdmin,async(req,res,next)=>{try{const [rates,schools,history]=await Promise.all([query(`SELECT m.code,m.name,COALESCE(r.points_per_kg,0) points_per_kg FROM materials m LEFT JOIN point_rates r ON r.material_code=m.code WHERE m.enabled=true ORDER BY m.name`),query(`SELECT id,name FROM schools WHERE status='active' ORDER BY name`),query(`SELECT l.*,s.name school_name,u.name actor_name FROM point_ledger l JOIN schools s ON s.id=l.school_id LEFT JOIN users u ON u.id=l.created_by ORDER BY l.created_at DESC LIMIT 60`)]);res.render('admin-points',{title:'Баллы и тарифы',rates:rates.rows,schools:schools.rows,history:history.rows});}catch(e){next(e)}});
app.post('/admin/points/rates',requireMainAdmin,async(req,res,next)=>{try{for(const code of ['paper','plastic']){const value=Number(req.body['rate_'+code]);if(!Number.isFinite(value)||value<0||value>10000)return redirectMsg(res,'/admin/points','Тариф должен быть от 0 до 10000 баллов за кг.');await query(`INSERT INTO point_rates(material_code,points_per_kg,updated_by,updated_at) VALUES($1,$2,$3,NOW()) ON CONFLICT(material_code) DO UPDATE SET points_per_kg=EXCLUDED.points_per_kg,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[code,value,req.session.user.id]);}await audit(req.session.user,'update_point_rates','point_rates');res.redirect('/admin/points?message='+encodeURIComponent('Тарифы обновлены. Старые начисления не изменяются.'));}catch(e){next(e)}});
app.post('/admin/points/award',requireMainAdmin,async(req,res,next)=>{try{const schoolId=Number(req.body.school_id),points=Number(req.body.points),reason=String(req.body.reason||'').trim();if(!Number.isInteger(schoolId)||!Number.isFinite(points)||points===0||Math.abs(points)>100000||reason.length<4||reason.length>500)return redirectMsg(res,'/admin/points','Укажите школу, количество баллов и причину.');const s=await query(`SELECT id FROM schools WHERE id=$1 AND status='active'`,[schoolId]);if(!s.rowCount)return redirectMsg(res,'/admin/points','Школа не найдена.');await query(`INSERT INTO point_ledger(school_id,kind,points,reason,created_by) VALUES($1,'event',$2,$3,$4)`,[schoolId,points,reason,req.session.user.id]);await audit(req.session.user,'manual_points_award','point_ledger',schoolId,{points,reason});await notify({schoolId,title:'Изменение мотивационных баллов',body:'Администрация внесла изменение в ваш баланс. Подробности доступны в кабинете школы.'});res.redirect('/admin/points?message='+encodeURIComponent('Баллы добавлены в историю.'));}catch(e){next(e)}});
app.get('/admin/audit',requireMainAdmin,async(req,res,next)=>{try{const r=await query('SELECT a.*,u.name user_name FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.created_at DESC LIMIT 200');res.render('audit',{title:'Журнал действий',items:r.rows});}catch(e){next(e)}});

/* Полная очистка данных проекта. Доступна только главному администратору. */
app.get('/admin/clean-test-data',requireMainAdmin,async(req,res,next)=>{
 try{
  const [schools,classes,entries,newsCount,missions,schoolUsers,feedbackCount,eventsCount,pointsCount]=await Promise.all([
   query('SELECT COUNT(*)::int count FROM schools'),
   query('SELECT COUNT(*)::int count FROM classes'),
   query('SELECT COUNT(*)::int count FROM collection_entries'),
   query('SELECT COUNT(*)::int count FROM news'),
   query('SELECT COUNT(*)::int count FROM eco_missions'),
   query("SELECT COUNT(*)::int count FROM users WHERE role='school'"),
   query('SELECT COUNT(*)::int count FROM feedback'),
   query('SELECT COUNT(*)::int count FROM eco_events'),
   query('SELECT COUNT(*)::int count FROM eco_collection_points')
  ]);
  res.render('clean-test-data',{title:'Очистка данных проекта',preview:{
   schools:schools.rows[0].count,classes:classes.rows[0].count,entries:entries.rows[0].count,
   news:newsCount.rows[0].count,missions:missions.rows[0].count,schoolUsers:schoolUsers.rows[0].count,
   feedback:feedbackCount.rows[0].count,events:eventsCount.rows[0].count,points:pointsCount.rows[0].count
  }});
 }catch(e){next(e)}
});
app.post('/admin/clean-test-data',requireMainAdmin,async(req,res,next)=>{
 if(req.body.confirm!=='ОЧИСТИТЬ')return redirectMsg(res,'/admin/clean-test-data','Для запуска введите слово ОЧИСТИТЬ.');
 let client;
 try{
  client=await pool.connect();
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(72420261127)');
  const before=await client.query(`SELECT
   (SELECT COUNT(*)::int FROM schools) schools,
   (SELECT COUNT(*)::int FROM classes) classes,
   (SELECT COUNT(*)::int FROM collection_entries) entries,
   (SELECT COUNT(*)::int FROM news) news,
   (SELECT COUNT(*)::int FROM eco_missions) missions,
   (SELECT COUNT(*)::int FROM users WHERE role='school') school_users,
   (SELECT COUNT(*)::int FROM feedback) feedback,
   (SELECT COUNT(*)::int FROM eco_events) events,
   (SELECT COUNT(*)::int FROM eco_collection_points) collection_points`);
  // Удаляем пользовательский контент и справочные записи, созданные администраторами.
  await client.query('DELETE FROM notifications');
  await client.query('DELETE FROM feedback');
  await client.query('DELETE FROM documents');
  await client.query('DELETE FROM news');
  await client.query('DELETE FROM eco_missions');
  await client.query('DELETE FROM eco_events');
  await client.query('DELETE FROM eco_expeditions');
  await client.query('DELETE FROM eco_collection_points');
  // Удаление школ каскадно очищает классы, учеников, сборы, грамоты,
  // баллы, достижения, заявки, экспедиционные отчёты и школьные обращения.
  await client.query('DELETE FROM schools');
  await client.query("DELETE FROM users WHERE role='school'");
  // Удаляем сообщения из старых сессий; текущую сессию главного администратора сохраняем.
  await client.query('DELETE FROM "session" WHERE sid <> $1',[req.sessionID]);
  // Журнал очищается вместе с тестовыми данными; оставляем только запись о самой очистке.
  await client.query('DELETE FROM audit_log');
  await client.query(
   'INSERT INTO audit_log(actor_id,action,entity,details) VALUES($1,$2,$3,$4::jsonb)',
   [req.session.user.id,'reset_project_data','database',JSON.stringify(before.rows[0])]
  );
  await client.query('COMMIT');
  res.redirect('/admin/clean-test-data?message='+encodeURIComponent('Очистка завершена. Тестовые данные удалены, главный администратор и системные справочники сохранены.'));
 }catch(e){
  if(client)await client.query('ROLLBACK').catch(()=>{});
  next(e);
 }finally{if(client)client.release()}
});

/* ЭкоШкола Ошмяны Лайв — открытая панель подтверждённых результатов школы. */
app.get('/live',async(req,res,next)=>{try{
 // Каждый блок загружается независимо: сбой необязательной статистики не закрывает всю панель.
 const defaults={
  totals:{total_kg:0,classes:0},
  trend:[],materials:[],leaders:[],recent:[]
 };
 const jobs=[
  ['totals',query(`SELECT
   (SELECT COALESCE(SUM(e.quantity),0)::numeric(14,2) FROM collection_entries e JOIN schools s ON s.id=e.school_id WHERE e.status='approved' AND s.status='active') total_kg,
   (SELECT COUNT(*)::int FROM classes c JOIN schools s ON s.id=c.school_id
    WHERE c.active=true AND s.status='active' AND c.name ~ '^(5|6|7|8|9|10|11)([^0-9]|$)') classes`)],
  ['trend',query(`SELECT to_char(e.period_month,'YYYY-MM') month,COALESCE(SUM(e.quantity),0)::numeric(14,2) kg
   FROM collection_entries e JOIN schools s ON s.id=e.school_id
   WHERE e.status='approved' AND s.status='active' AND e.period_month>=date_trunc('month',CURRENT_DATE)-interval '5 months'
   GROUP BY e.period_month ORDER BY e.period_month`)],
  ['materials',query(`SELECT m.name,COALESCE((SELECT SUM(e.quantity) FROM collection_entries e
    JOIN schools s ON s.id=e.school_id WHERE e.material_code=m.code AND e.status='approved' AND s.status='active'),0)::numeric(14,2) kg
   FROM materials m WHERE m.enabled=true ORDER BY kg DESC,m.name`)],
  ['leaders',query(`SELECT c.id,c.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) kg
   FROM classes c JOIN schools s ON s.id=c.school_id
   JOIN collection_entries e ON e.class_id=c.id AND e.status='approved'
   WHERE c.active=true AND s.status='active'
    AND c.name ~ '^(5|6|7|8|9|10|11)([^0-9]|$)'
   GROUP BY c.id,c.name HAVING COALESCE(SUM(e.quantity),0)>0
   ORDER BY kg DESC,c.name LIMIT 5`)],
  ['recent',query(`SELECT s.name school,c.name class,m.name material,e.quantity,e.created_at
   FROM collection_entries e JOIN schools s ON s.id=e.school_id
   LEFT JOIN classes c ON c.id=e.class_id JOIN materials m ON m.code=e.material_code
   WHERE e.status='approved' AND s.status='active' ORDER BY e.created_at DESC LIMIT 8`)],
 ];
 const results=await Promise.allSettled(jobs.map(x=>x[1]));
 const data={...defaults};
 results.forEach((result,i)=>{
  const key=jobs[i][0];
  if(result.status==='fulfilled'){
   if(key==='totals')data.totals=result.value.rows[0]||defaults.totals;
   else data[key]=result.value.rows;
  }else{
   console.error('LIVE: не удалось загрузить блок '+key+':',result.reason?.message||result.reason);
  }
 });
 res.render('live',{title:'ЭкоШкола Ошмяны LIVE',...data});
}catch(e){console.error('LIVE dashboard render error:',e);next(e)}});
/* Экопаспорта классов: публичны только агрегаты, имена учеников не раскрываются. */
app.get('/class-passports',async(req,res,next)=>{try{
 const r=await query(`SELECT c.id,c.name class_name,s.name school_name,s.id school_id,
  (SELECT COUNT(*)::int FROM students st WHERE st.class_id=c.id) roster_count,
  COALESCE((SELECT SUM(e.quantity) FROM collection_entries e WHERE e.class_id=c.id AND e.status='approved'),0)::numeric(14,2) approved_kg,
  (SELECT COUNT(*)::int FROM collection_entries e WHERE e.class_id=c.id AND e.status='approved') approved_entries
  FROM classes c JOIN schools s ON s.id=c.school_id
  WHERE c.active=true AND s.status='active' AND c.name ~ '^(5|6|7|8|9|10|11)([^0-9]|$)'
  ORDER BY approved_kg DESC,c.name`);
 res.render('class-passports',{title:'Классы школы',classes:r.rows});
}catch(e){next(e)}});
app.get('/class-passports/:id',async(req,res,next)=>{try{
 const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.sendStatus(404);
 const [base,materials]=await Promise.all([
  query(`SELECT c.id,c.name class_name,c.students,s.id school_id,s.name school_name,
   COUNT(DISTINCT st.id)::int roster_count,
   COALESCE((SELECT SUM(e.quantity) FROM collection_entries e WHERE e.class_id=c.id AND e.status='approved'),0)::numeric(14,2) approved_kg,
   (SELECT COUNT(*)::int FROM collection_entries e WHERE e.class_id=c.id AND e.status='approved') approved_entries
   FROM classes c JOIN schools s ON s.id=c.school_id
   LEFT JOIN students st ON st.class_id=c.id
   WHERE c.id=$1 AND c.active=true AND s.status='active' AND c.name ~ '^(5|6|7|8|9|10|11)([^0-9]|$)'
   GROUP BY c.id,s.id`,[id]),
  query(`SELECT m.name,COALESCE(SUM(e.quantity),0)::numeric(14,2) kg
   FROM materials m LEFT JOIN collection_entries e ON e.material_code=m.code AND e.class_id=$1 AND e.status='approved' WHERE m.enabled=true
   GROUP BY m.code,m.name ORDER BY kg DESC,m.name`,[id])
 ]);
 if(!base.rowCount)return res.status(404).render('error',{title:'Класс не найден',message:'Экопаспорт класса недоступен.'});
 res.render('class-passport',{title:'Экопаспорт '+base.rows[0].class_name,info:base.rows[0],materials:materials.rows});
}catch(e){next(e)}});
/* Экологические экспедиции района. */
app.get('/expeditions',async(req,res,next)=>{try{
 const schoolId=req.session.user?.role==='school'?req.session.user.school_id:null;
 const r=await query(`SELECT x.*,
  (SELECT COUNT(*)::int FROM (
    SELECT p.school_id FROM expedition_participants p WHERE p.expedition_id=x.id
    UNION
    SELECT e.school_id FROM collection_entries e JOIN schools s ON s.id=e.school_id
     WHERE e.status='approved' AND s.status='active'
      AND e.period_month>=date_trunc('month',x.starts_on)::date
      AND e.period_month<=date_trunc('month',COALESCE(x.ends_on,CURRENT_DATE))::date
  ) contributors) participant_count,
  (SELECT COALESCE(SUM(e.quantity),0)::numeric(14,2) FROM collection_entries e JOIN schools s ON s.id=e.school_id
   WHERE s.status='active' AND e.status='approved'
    AND e.period_month>=date_trunc('month',x.starts_on)::date
    AND e.period_month<=date_trunc('month',COALESCE(x.ends_on,CURRENT_DATE))::date) progress_kg,
  EXISTS(SELECT 1 FROM expedition_participants p WHERE p.expedition_id=x.id AND p.school_id=$1) joined,
  (x.starts_on<=CURRENT_DATE AND (x.ends_on IS NULL OR x.ends_on>=CURRENT_DATE)) can_join,
  (SELECT es.status FROM expedition_submissions es WHERE es.expedition_id=x.id AND es.school_id=$1) submission_status
  FROM eco_expeditions x WHERE x.active=true ORDER BY x.starts_on DESC,x.created_at DESC`,[schoolId]);
 res.render('expeditions',{title:'Экологические экспедиции',items:r.rows,adminMode:false,submissions:[]});
}catch(e){next(e)}});
app.get('/admin/expeditions',requireAdmin,async(req,res,next)=>{try{
 const [items,submissions]=await Promise.all([
  query(`SELECT x.*,
   (SELECT COUNT(*)::int FROM (
    SELECT p.school_id FROM expedition_participants p WHERE p.expedition_id=x.id
    UNION
    SELECT e.school_id FROM collection_entries e JOIN schools s ON s.id=e.school_id
     WHERE e.status='approved' AND s.status='active'
      AND e.period_month>=date_trunc('month',x.starts_on)::date
      AND e.period_month<=date_trunc('month',COALESCE(x.ends_on,CURRENT_DATE))::date
   ) contributors) participant_count,
   (SELECT COALESCE(SUM(e.quantity),0)::numeric(14,2) FROM collection_entries e JOIN schools s ON s.id=e.school_id
    WHERE s.status='active' AND e.status='approved'
     AND e.period_month>=date_trunc('month',x.starts_on)::date
     AND e.period_month<=date_trunc('month',COALESCE(x.ends_on,CURRENT_DATE))::date) progress_kg,
   false joined,NULL::text submission_status FROM eco_expeditions x ORDER BY x.created_at DESC`),
  query(`SELECT es.*,x.title_ru,s.name school_name FROM expedition_submissions es
   JOIN eco_expeditions x ON x.id=es.expedition_id JOIN schools s ON s.id=es.school_id
   ORDER BY CASE WHEN es.status='pending' THEN 0 ELSE 1 END,es.created_at DESC LIMIT 100`)
 ]);
 res.render('expeditions',{title:'Управление экспедициями',items:items.rows,adminMode:true,submissions:submissions.rows});
}catch(e){next(e)}});
app.post('/admin/expeditions/:id/status',requireAdmin,async(req,res,next)=>{try{
 const active=req.body.active==='true';
 const r=await query('UPDATE eco_expeditions SET active=$1 WHERE id=$2 RETURNING id',[active,req.params.id]);
 if(!r.rowCount)return redirectMsg(res,'/admin/expeditions','Экспедиция не найдена.');
 await audit(req.session.user,'change_expedition_status','eco_expeditions',req.params.id,{active});
 res.redirect('/admin/expeditions?message='+encodeURIComponent(active?'Экспедиция опубликована.':'Экспедиция скрыта.'));
}catch(e){next(e)}});
app.post('/admin/expeditions',requireAdmin,async(req,res,next)=>{try{
 const titleRu=String(req.body.title_ru||'').trim(),titleBy=String(req.body.title_by||'').trim();
 const descRu=String(req.body.description_ru||'').trim(),descBy=String(req.body.description_by||'').trim();
 const target=Number(req.body.target_kg),points=Number(req.body.points);
 const start=String(req.body.starts_on||new Date().toISOString().slice(0,10)),end=String(req.body.ends_on||'');
 if(titleRu.length<3||titleRu.length>140||titleBy.length<3||titleBy.length>140||descRu.length<10||descRu.length>1200||descBy.length<10||descBy.length>1200||!Number.isFinite(target)||target<=0||target>10000000||!Number.isInteger(points)||points<0||points>10000||!/^\d{4}-\d{2}-\d{2}$/.test(start)||(end&&!/^\d{4}-\d{2}-\d{2}$/.test(end))||(end&&end<start))return redirectMsg(res,'/admin/expeditions','Проверьте названия, описания, цель, баллы и даты.');
 await query('INSERT INTO eco_expeditions(title_ru,title_by,description_ru,description_by,target_kg,points,starts_on,ends_on,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[titleRu,titleBy,descRu,descBy,target,points,start,end||null,req.session.user.id]);
 await audit(req.session.user,'create_expedition','eco_expeditions',null,{title:titleRu,target,points});
 res.redirect('/admin/expeditions?message='+encodeURIComponent('Новая экспедиция опубликована.'));
}catch(e){next(e)}});
app.post('/expeditions/:id/join',requireSchool,async(req,res,next)=>{try{
 const expedition=await query('SELECT id FROM eco_expeditions WHERE id=$1 AND active=true AND starts_on<=CURRENT_DATE AND (ends_on IS NULL OR ends_on>=CURRENT_DATE)',[req.params.id]);
 if(!expedition.rowCount)return redirectMsg(res,'/expeditions','Эта экспедиция сейчас недоступна.');
 await query('INSERT INTO expedition_participants(expedition_id,school_id) VALUES($1,$2) ON CONFLICT(expedition_id,school_id) DO NOTHING',[req.params.id,req.session.user.school_id]);
 await notify({schoolId:req.session.user.school_id,title:'Школа присоединилась к экспедиции',body:'Команда зарегистрирована в экологической экспедиции района.'});
 res.redirect('/expeditions?message='+encodeURIComponent('Ваша школа участвует в экспедиции!'));
}catch(e){next(e)}});
app.post('/expeditions/:id/submit',requireSchool,async(req,res,next)=>{try{
 const note=String(req.body.note||'').trim();if(note.length<10||note.length>1000)return redirectMsg(res,'/expeditions','Опишите результат экспедиции: от 10 до 1000 символов.');
 const r=await query(`INSERT INTO expedition_submissions(expedition_id,school_id,note)
  SELECT x.id,$2,$3 FROM eco_expeditions x JOIN expedition_participants p ON p.expedition_id=x.id AND p.school_id=$2
  WHERE x.id=$1 AND x.active=true
  ON CONFLICT(expedition_id,school_id) DO UPDATE SET note=EXCLUDED.note,status='pending',reviewed_by=NULL,reviewed_at=NULL,created_at=NOW()
  WHERE expedition_submissions.status='rejected'
  RETURNING id`,[req.params.id,req.session.user.school_id,note]);
 if(!r.rowCount)return redirectMsg(res,'/expeditions','Сначала присоединитесь к экспедиции. Если отчёт уже на проверке или подтверждён, повторная отправка недоступна.');
 await notify({userId:null,schoolId:req.session.user.school_id,title:'Отчёт экспедиции отправлен',body:'Администрация проверит результат участия вашей команды.'});
 res.redirect('/expeditions?message='+encodeURIComponent('Отчёт отправлен администрации.'));
}catch(e){next(e)}});
app.post('/admin/expeditions/:id/review',requireAdmin,async(req,res,next)=>{let client;try{
 const status=String(req.body.status||'');if(!['approved','rejected'].includes(status))return redirectMsg(res,'/admin/expeditions','Недопустимый статус.');
 client=await pool.connect();await client.query('BEGIN');
 const result=await client.query(`UPDATE expedition_submissions SET status=$1,reviewed_by=$2,reviewed_at=NOW()
  WHERE id=$3 AND status='pending' RETURNING expedition_id,school_id`,[status,req.session.user.id,req.params.id]);
 if(!result.rowCount){await client.query('ROLLBACK');return redirectMsg(res,'/admin/expeditions','Отчёт уже обработан или не найден.');}
 const item=result.rows[0];
 if(status==='approved'){
  const exp=await client.query('SELECT title_ru,points FROM eco_expeditions WHERE id=$1',[item.expedition_id]);
  if(exp.rowCount&&Number(exp.rows[0].points)>0)await client.query("INSERT INTO point_ledger(school_id,kind,points,reason,created_by) VALUES($1,'event',$2,$3,$4)",[item.school_id,Number(exp.rows[0].points),'Участие в экспедиции: '+exp.rows[0].title_ru,req.session.user.id]);
 }
 await client.query('COMMIT');
 await notify({schoolId:item.school_id,title:status==='approved'?'Экспедиция подтверждена':'Нужны уточнения по экспедиции',body:status==='approved'?'Администрация подтвердила результат. Дополнительные баллы начислены.':'Администрация отклонила отчёт. Можно подготовить и отправить его повторно.'});
 if(status==='approved')await awardEligibleAchievements(item.school_id);
 await audit(req.session.user,'review_expedition','expedition_submissions',req.params.id,{status});
 res.redirect('/admin/expeditions?message='+encodeURIComponent('Решение по отчёту сохранено.'));
}catch(e){if(client)try{await client.query('ROLLBACK')}catch{};next(e)}finally{if(client)client.release()}});


/* Полезные сервисы для жителей района. */
app.get('/eco-map',async(req,res,next)=>{try{
 const r=await query("SELECT * FROM eco_collection_points WHERE active=true ORDER BY locality,name");
 res.render('eco-map',{title:'ЭКОКАРТА района',points:r.rows});
}catch(e){next(e)}});
app.get('/eco-calculator',(req,res)=>res.render('eco-calculator',{title:'ЭКОКАЛЬКУЛЯТОР'}));
app.get('/sorting-guide',(req,res)=>res.render('sorting-guide',{title:'Справочник сортировки'}));
app.get('/eco-calendar',async(req,res,next)=>{try{
 const r=await query("SELECT * FROM eco_events WHERE active=true ORDER BY event_date ASC LIMIT 100");
 res.render('eco-calendar',{title:'ЭКОКАЛЕНДАРЬ',events:r.rows});
}catch(e){next(e)}});
app.get('/resident-help',(req,res)=>res.render('resident-help',{title:'Помощь жителям'}));

/* Администрация управляет пунктами приёма и районными мероприятиями. */
app.get('/admin/eco-services',requireAdmin,async(req,res,next)=>{try{
 const [points,events]=await Promise.all([
  query('SELECT * FROM eco_collection_points ORDER BY active DESC,locality,name'),
  query('SELECT * FROM eco_events ORDER BY event_date DESC,created_at DESC')
 ]);
 res.render('admin-eco-services',{title:'Эко-сервисы района',points:points.rows,events:events.rows});
}catch(e){next(e)}});
app.post('/admin/eco-points',requireAdmin,async(req,res,next)=>{try{
 const name=String(req.body.name||'').trim(),locality=String(req.body.locality||'').trim(),address=String(req.body.address||'').trim();
 const materials=Array.isArray(req.body.materials)?req.body.materials.map(String):[String(req.body.materials||'')];
 const allowed=['paper','plastic'];
 const selected=materials.filter(x=>allowed.includes(x));
 const latRaw=String(req.body.latitude||'').trim(),lonRaw=String(req.body.longitude||'').trim();
 const lat=latRaw===''?null:Number(latRaw),lon=lonRaw===''?null:Number(lonRaw);
 const schedule=String(req.body.schedule||'').trim(),contact=String(req.body.contact||'').trim(),note=String(req.body.note||'').trim();
 if(name.length<2||name.length>140||locality.length<2||locality.length>100||address.length<3||address.length>240||!selected.length||((lat===null)!==(lon===null))||(lat!==null&&(!Number.isFinite(lat)||lat < -90||lat>90||!Number.isFinite(lon)||lon < -180||lon>180))||schedule.length>180||contact.length>160||note.length>500)
  return redirectMsg(res,'/admin/eco-services','Проверьте название, населённый пункт, адрес, виды вторсырья и координаты.');
 await query('INSERT INTO eco_collection_points(name,locality,address,materials,latitude,longitude,schedule,contact,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[name,locality,address,selected,lat,lon,schedule||null,contact||null,note||null,req.session.user.id]);
 await audit(req.session.user,'create_eco_point','eco_collection_points',null,{name,locality,materials:selected});
 res.redirect('/admin/eco-services?message='+encodeURIComponent('Пункт приёма добавлен.'));
}catch(e){next(e)}});
app.post('/admin/eco-points/:id/status',requireAdmin,async(req,res,next)=>{try{
 const active=req.body.active==='true';
 const r=await query('UPDATE eco_collection_points SET active=$1 WHERE id=$2 RETURNING id',[active,req.params.id]);
 if(!r.rowCount)return redirectMsg(res,'/admin/eco-services','Пункт не найден.');
 await audit(req.session.user,'change_eco_point_status','eco_collection_points',req.params.id,{active});
 res.redirect('/admin/eco-services?message='+encodeURIComponent(active?'Пункт опубликован.':'Пункт скрыт.'));
}catch(e){next(e)}});
app.post('/admin/eco-events',requireAdmin,async(req,res,next)=>{try{
 const title=String(req.body.title||'').trim(),description=String(req.body.description||'').trim();
 const date=String(req.body.event_date||''),locality=String(req.body.locality||'').trim(),address=String(req.body.address||'').trim(),url=String(req.body.signup_url||'').trim();
 const parsed=new Date(date);
 if(title.length<3||title.length>140||description.length<10||description.length>1600||!date||Number.isNaN(parsed.getTime())||locality.length>100||address.length>240||(url&&!/^https:\/\//i.test(url))||url.length>500)
  return redirectMsg(res,'/admin/eco-services','Проверьте название, описание, дату и ссылку на регистрацию (только HTTPS).');
 await query('INSERT INTO eco_events(title,description,event_date,locality,address,signup_url,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)',[title,description,parsed.toISOString(),locality||null,address||null,url||null,req.session.user.id]);
 await audit(req.session.user,'create_eco_event','eco_events',null,{title,event_date:parsed.toISOString()});
 res.redirect('/admin/eco-services?message='+encodeURIComponent('Мероприятие добавлено в календарь.'));
}catch(e){next(e)}});
app.post('/admin/eco-events/:id/status',requireAdmin,async(req,res,next)=>{try{
 const active=req.body.active==='true';
 const r=await query('UPDATE eco_events SET active=$1 WHERE id=$2 RETURNING id',[active,req.params.id]);
 if(!r.rowCount)return redirectMsg(res,'/admin/eco-services','Мероприятие не найдено.');
 await audit(req.session.user,'change_eco_event_status','eco_events',req.params.id,{active});
 res.redirect('/admin/eco-services?message='+encodeURIComponent(active?'Мероприятие опубликовано.':'Мероприятие скрыто.'));
}catch(e){next(e)}});

app.get('/city-builder',(req,res)=>res.render('city-builder',{title:'Город будущего'}));
app.use((req,res)=>res.status(404).render('error',{title:'Страница не найдена',message:'Такой страницы нет. Проверьте адрес или вернитесь на главную.'}));
app.use((err,req,res,next)=>{console.error(err);if(res.headersSent)return next(err);res.status(500).render('error',{title:'Ошибка сервера',message:process.env.NODE_ENV==='production'?'Произошла ошибка. Попробуйте позже.':err.message});});
// Runtime migration: keep only paper and plastic available for new collections.
(async()=>{
 try{
  await query("CREATE TABLE IF NOT EXISTS manual_certificates (id BIGSERIAL PRIMARY KEY,school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,recipient_type TEXT NOT NULL CHECK(recipient_type IN ('student','class','school')),recipient_name TEXT NOT NULL,class_name TEXT,reason TEXT NOT NULL,achievement TEXT,created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await query("CREATE TABLE IF NOT EXISTS deputy_messages (id BIGSERIAL PRIMARY KEY,school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,sender_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,sender_role TEXT NOT NULL CHECK(sender_role IN ('deputy','admin')),kind TEXT NOT NULL DEFAULT 'message' CHECK(kind IN ('message','news','task','info')),subject TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','answered','approved','rejected','revision')),admin_reply TEXT,replied_by BIGINT REFERENCES users(id) ON DELETE SET NULL,replied_at TIMESTAMPTZ,read_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await query('CREATE INDEX IF NOT EXISTS idx_deputy_messages_school ON deputy_messages(school_id,created_at)');
  await query("ALTER TABLE materials ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT true");
  await query("UPDATE materials SET enabled=(code IN ('paper','plastic'))");
  app.listen(PORT,()=>console.log(`ЭкоШкола Ошмяны listening on ${PORT}`));
 }catch(error){
  console.error('Не удалось применить миграцию категорий вторсырья:',error);
  process.exit(1);
 }
})();
