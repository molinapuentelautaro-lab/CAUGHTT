/* Backend local de CAUGHT!: SQLite, contraseñas hasheadas y sesiones. */
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const {DatabaseSync}=require('node:sqlite');
const ROOT=__dirname,DATA_DIR=path.join(ROOT,'data'),DB_PATH=path.resolve(process.env.CAUGHT_DB_PATH||path.join(DATA_DIR,'caught.db')),PORT=Number(process.env.PORT||3000);
fs.mkdirSync(path.dirname(DB_PATH),{recursive:true});
const db=new DatabaseSync(DB_PATH);
db.exec(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,password_salt TEXT NOT NULL,created_at TEXT NOT NULL,reset_hash TEXT,reset_salt TEXT,reset_expires INTEGER);CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY,user_id TEXT NOT NULL,created_at TEXT NOT NULL,FOREIGN KEY(user_id) REFERENCES users(id));CREATE TABLE IF NOT EXISTS game_progress (user_id TEXT PRIMARY KEY,progress TEXT NOT NULL,updated_at TEXT NOT NULL,FOREIGN KEY(user_id) REFERENCES users(id));`);
const hash=(value,salt=crypto.randomBytes(16).toString('hex'))=>new Promise((ok,fail)=>crypto.scrypt(value,salt,64,(err,key)=>err?fail(err):ok({salt,hash:key.toString('hex')})));
async function matches(value,savedHash,savedSalt){if(!savedHash||!savedSalt)return false;const candidate=await hash(value,savedSalt);return crypto.timingSafeEqual(Buffer.from(candidate.hash,'hex'),Buffer.from(savedHash,'hex'));}
function json(res,status,body){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(body));}
function readBody(req){return new Promise((ok,fail)=>{let body='';req.on('data',chunk=>{body+=chunk;if(body.length>100000)req.destroy();});req.on('end',()=>{try{ok(JSON.parse(body||'{}'));}catch{fail(new Error('JSON inválido'));}});req.on('error',fail);});}
const validEmail=email=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),validPassword=password=>typeof password==='string'&&password.length>=6;
const tokenFrom=req=>{const header=String(req.headers.authorization||'');return header.startsWith('Bearer ')?header.slice(7):'';};
const tokenFromCookie=req=>{const cookie=String(req.headers.cookie||'').split(';').map(value=>value.trim()).find(value=>value.startsWith('caught_session='));return cookie?decodeURIComponent(cookie.slice('caught_session='.length)):'';};
const sessionToken=req=>tokenFrom(req)||tokenFromCookie(req);
const sessionCookie=token=>`caught_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60*60*24*7}`;
const clearSessionCookie='caught_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0';
const publicUser=user=>({name:user.name,email:user.email});
function newSession(userId){const token=crypto.randomBytes(32).toString('hex');db.prepare('INSERT INTO sessions (token,user_id,created_at) VALUES (?,?,?)').run(token,userId,new Date().toISOString());return token;}
async function api(req,res){
 const data=['POST','PUT'].includes(req.method)?await readBody(req):{},email=String(data.email||'').trim().toLowerCase();
 if(req.url==='/api/auth/register'){
  const name=String(data.name||'').trim();
  if(name.length<3||!validEmail(email)||!validPassword(data.password))return json(res,400,{error:'Completá nombre, correo válido y una contraseña de al menos 6 caracteres.'});
  if(db.prepare('SELECT id FROM users WHERE email=?').get(email))return json(res,409,{error:'Ya existe una cuenta con ese correo.'});
  const password=await hash(data.password),user={id:crypto.randomUUID(),name,email,createdAt:new Date().toISOString()};
  db.prepare('INSERT INTO users (id,name,email,password_hash,password_salt,created_at) VALUES (?,?,?,?,?,?)').run(user.id,user.name,user.email,password.hash,password.salt,user.createdAt);
  const token=newSession(user.id);res.setHeader('Set-Cookie',sessionCookie(token));
  return json(res,201,{message:'Cuenta creada correctamente.',token,user:publicUser(user)});
 }
 if(req.url==='/api/auth/login'){
  const user=db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if(!user||!(await matches(data.password||'',user.password_hash,user.password_salt)))return json(res,401,{error:'Correo o contraseña incorrectos.'});
  const token=newSession(user.id);res.setHeader('Set-Cookie',sessionCookie(token));
  return json(res,200,{message:'Sesión iniciada.',token,user:publicUser(user)});
 }
 if(req.url==='/api/auth/session'){
  const user=db.prepare('SELECT users.name,users.email FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.token=?').get(sessionToken(req));
  return user?json(res,200,{user}):json(res,401,{error:'Sesión no válida.'});
 }
 if(req.url==='/api/progress'&&(req.method==='GET'||req.method==='PUT'||req.method==='DELETE')){
  const user=db.prepare('SELECT users.id FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.token=?').get(sessionToken(req));
  if(!user)return json(res,401,{error:'Iniciá sesión para acceder al progreso.'});
  if(req.method==='GET'){
   const saved=db.prepare('SELECT progress,updated_at FROM game_progress WHERE user_id=?').get(user.id);
   return json(res,200,{progress:saved?JSON.parse(saved.progress):null,updatedAt:saved?.updated_at||null});
  }
  if(req.method==='DELETE'){
   db.prepare('DELETE FROM game_progress WHERE user_id=?').run(user.id);
   return json(res,200,{message:'Progreso eliminado.'});
  }
  if(!data.progress||typeof data.progress!=='object'||Array.isArray(data.progress))return json(res,400,{error:'El progreso enviado no es válido.'});
  const serialized=JSON.stringify(data.progress);
  if(serialized.length>90000)return json(res,413,{error:'El progreso supera el tamaño permitido.'});
  db.prepare('INSERT INTO game_progress (user_id,progress,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET progress=excluded.progress,updated_at=excluded.updated_at').run(user.id,serialized,new Date().toISOString());
  return json(res,200,{message:'Progreso guardado.'});
 }
 if(req.url==='/api/auth/logout'){const token=sessionToken(req);if(token)db.prepare('DELETE FROM sessions WHERE token=?').run(token);res.setHeader('Set-Cookie',clearSessionCookie);return json(res,200,{message:'Sesión cerrada.'});}
 if(req.url==='/api/auth/request-reset'){
  const user=db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if(!user)return json(res,200,{message:'Si existe una cuenta, se enviaron instrucciones.'});
  const code=String(crypto.randomInt(100000,1000000)),reset=await hash(code);
  db.prepare('UPDATE users SET reset_hash=?,reset_salt=?,reset_expires=? WHERE id=?').run(reset.hash,reset.salt,Date.now()+15*60*1000,user.id);
  console.log(`Código de recuperación para ${email}: ${code}`);
  return json(res,200,{message:'Revisá el código de recuperación.',developmentCode:process.env.NODE_ENV==='production'?undefined:code});
 }
 if(req.url==='/api/auth/reset-password'){
  const user=db.prepare('SELECT * FROM users WHERE email=?').get(email),valid=user?.reset_expires>=Date.now()&&await matches(String(data.code||''),user?.reset_hash,user?.reset_salt);
  if(!valid)return json(res,400,{error:'El código no es válido o venció.'});
  if(!validPassword(data.password))return json(res,400,{error:'La nueva contraseña debe tener al menos 6 caracteres.'});
  const password=await hash(data.password);db.prepare('UPDATE users SET password_hash=?,password_salt=?,reset_hash=NULL,reset_salt=NULL,reset_expires=NULL WHERE id=?').run(password.hash,password.salt,user.id);db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
  return json(res,200,{message:'Contraseña actualizada. Ya podés iniciar sesión.'});
 }
 return json(res,404,{error:'Ruta no encontrada.'});
}
const MIME={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'application/javascript; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.ttf':'font/ttf','.woff2':'font/woff2'};
const server=http.createServer(async(req,res)=>{try{if(req.url.startsWith('/api/'))return await api(req,res);const pathname=req.url==='/'?'/index/index.html':decodeURIComponent(req.url.split('?')[0]),file=path.resolve(ROOT,'.'+pathname);if(!file.startsWith(ROOT+path.sep))return json(res,403,{error:'Acceso denegado.'});fs.readFile(file,(err,content)=>{if(err)return res.end('Archivo no encontrado');res.writeHead(200,{'Content-Type':MIME[path.extname(file).toLowerCase()]||'application/octet-stream'});res.end(content);});}catch{json(res,500,{error:'Error interno del servidor.'});}});
server.on('error',error=>{console.error(`No se pudo iniciar el servidor: ${error.message}`);process.exitCode=1;});
server.listen(PORT,()=>console.log(`CAUGHT! listo en http://localhost:${PORT}`));
