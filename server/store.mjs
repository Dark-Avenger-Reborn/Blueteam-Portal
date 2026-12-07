import {DatabaseSync} from 'node:sqlite';
import {createCipheriv,createDecipheriv,createHash,randomBytes,timingSafeEqual,scryptSync} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
export function verifyPassword(password,encoded) {
  const [salt,hash] = (encoded||'').split(':');
  if(!salt || !/^[a-f0-9]{128}$/.test(hash||'')) return false;
  const candidate=scryptSync(password,salt,64);
  return timingSafeEqual(candidate,Buffer.from(hash,'hex'));
}
export class Store {
  constructor(file, secret) {
    if(secret.length<32) throw new Error('SESSION_SECRET must contain at least 32 characters.');
    mkdirSync(dirname(file),{recursive:true,mode:0o700});
    this.db=new DatabaseSync(file); this.key=createHash('sha256').update(secret).digest();
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY,payload TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS competition (id INTEGER PRIMARY KEY CHECK(id=1),running INTEGER NOT NULL,changed INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO competition (id,running,changed,revision) VALUES (1,0,0,0);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT,time INTEGER NOT NULL,actor TEXT NOT NULL,event TEXT NOT NULL,detail TEXT NOT NULL);`);
    const columns=this.db.prepare('PRAGMA table_info(competition)').all().map(column=>column.name);
    if (!columns.includes('folder_group_by')) this.db.exec("ALTER TABLE competition ADD COLUMN folder_group_by TEXT NOT NULL DEFAULT 'tags'");
    if (!columns.includes('folder_revision')) this.db.exec('ALTER TABLE competition ADD COLUMN folder_revision INTEGER NOT NULL DEFAULT 0');
  }
  encrypt(value) {const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',this.key,iv);const body=Buffer.concat([c.update(JSON.stringify(value)),c.final()]);return [iv,c.getAuthTag(),body].map(v=>v.toString('base64url')).join('.');}
  decrypt(value) {const [iv,tag,body]=value.split('.').map(v=>Buffer.from(v,'base64url'));const c=createDecipheriv('aes-256-gcm',this.key,iv);c.setAuthTag(tag);return JSON.parse(Buffer.concat([c.update(body),c.final()]).toString());}
  hash(token) {return createHash('sha256').update(token).digest('hex');}
  createSession(payload) {
    const token=randomBytes(32).toString('base64url'),expires=Date.now()+90*60*1000;
    this.db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
    this.db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(this.hash(token),this.encrypt({...payload,expires}),expires);
    return token;
  }
  getSession(token) {if(!token)return null;const row=this.db.prepare('SELECT * FROM sessions WHERE id=? AND expires>?').get(this.hash(token),Date.now());if(!row)return null;try{return this.decrypt(row.payload);}catch{return null;}}
  removeSession(token) {this.db.prepare('DELETE FROM sessions WHERE id=?').run(this.hash(token));}
  state() {const r=this.db.prepare('SELECT * FROM competition WHERE id=1').get();return {running:!!r.running,changed:r.changed,revision:r.revision,folderGroupBy:r.folder_group_by,folderRevision:r.folder_revision};}
  setState(running,actor) {this.db.prepare('UPDATE competition SET running=?,changed=?,revision=revision+1 WHERE id=1').run(running?1:0,Date.now());this.audit(actor,running?'Competition started':'Competition stopped','All team workspaces');return this.state();}
  setFolderGroupBy(groupBy,actor) {
    if (!['tags','pools'].includes(groupBy)) throw new Error('Choose tags or pools for VM folders.');
    const result=this.db.prepare('UPDATE competition SET folder_group_by=?,folder_revision=folder_revision+1 WHERE id=1 AND folder_group_by!=?').run(groupBy,groupBy);
    if (result.changes) this.audit(actor,'VM folder grouping changed',groupBy);
    return this.state();
  }
  audit(actor,event,detail='') {this.db.prepare('INSERT INTO audit(time,actor,event,detail) VALUES (?,?,?,?)').run(Date.now(),actor,event,detail);}
  auditLog() {return this.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 60').all();}
  teamCount() {return this.db.prepare('SELECT payload FROM sessions WHERE expires>?').all(Date.now()).map(v=>{try{return this.decrypt(v.payload);}catch{return {};}}).filter(v=>v.role==='team').length;}
}
