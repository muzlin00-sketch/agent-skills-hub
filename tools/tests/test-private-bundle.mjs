import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'private-bundle-test-'));
const cli=path.join(root,'tools/private-bundle.mjs');
const call=(home,...args)=>spawnSync(process.execPath,[cli,...args,'--home',home],{encoding:'utf8'});
try {
 const home=path.join(tmp,'home'), local=path.join(home,'.agents','local');
 fs.mkdirSync(path.join(local,'skills-private','demo'),{recursive:true});
 fs.writeFileSync(path.join(local,'skills-private','demo','SKILL.md'),'private skill');
 fs.mkdirSync(path.join(local,'knowledge-private'),{recursive:true});
 fs.writeFileSync(path.join(local,'knowledge-private','note.md'),'private note');
 fs.mkdirSync(path.join(local,'credentials'),{recursive:true}); fs.writeFileSync(path.join(local,'credentials','secret'),'never-export');
 const bundle=path.join(tmp,'assets.zip'); let r=call(home,'export','--out',bundle); assert.equal(r.status,0,r.stderr); assert.ok(fs.existsSync(bundle));
 r=call(home,'export','--out',path.join(tmp,'invalid.zip'),'--skills','../evil'); assert.equal(r.status,1); assert.match(r.stderr,/非法技能名/);
 const listing=spawnSync('unzip',['-Z1',bundle],{encoding:'utf8'}); assert.equal(listing.status,0); assert.ok(!listing.stdout.includes('credentials'));
 const target=path.join(tmp,'target'); r=call(target,'import','--in',bundle); assert.equal(r.status,0,r.stderr); assert.equal(fs.readFileSync(path.join(target,'.agents/local/skills-private/demo/SKILL.md'),'utf8'),'private skill');
 r=call(target,'import','--in',bundle); assert.equal(r.status,0); assert.match(r.stdout,/跳过已存在/);
 r=call(target,'import','--in',bundle,'--force'); assert.equal(r.status,0); assert.ok(fs.readdirSync(path.join(target,'.agents/local')).some(n=>n.startsWith('skills-private.bak-')));
 const unpack=path.join(tmp,'tamper'); fs.mkdirSync(unpack); r=spawnSync('unzip',['-q',bundle,'-d',unpack],{encoding:'utf8'}); assert.equal(r.status,0);
 fs.writeFileSync(path.join(unpack,'private-assets/skills-private/demo/SKILL.md'),'altered');
 const corrupt=path.join(tmp,'corrupt.zip'); r=spawnSync('zip',['-qr',corrupt,'private-assets'],{cwd:unpack,encoding:'utf8'}); assert.equal(r.status,0);
 const tamperHome=path.join(tmp,'tamper-home'); r=call(tamperHome,'import','--in',corrupt); assert.notEqual(r.status,0); assert.ok(!fs.existsSync(path.join(tamperHome,'.agents/local/skills-private')));
 // A checksum manifest cannot authorize paths outside the extracted package.
 const traversal=path.join(tmp,'traversal'); fs.mkdirSync(path.join(traversal,'private-assets'),{recursive:true});
 fs.writeFileSync(path.join(traversal,'private-assets','SHA256SUMS'),`${'0'.repeat(64)}  ../outside\n`);
 const traversalZip=path.join(tmp,'traversal.zip'); r=spawnSync('zip',['-qr',traversalZip,'private-assets'],{cwd:traversal,encoding:'utf8'}); assert.equal(r.status,0);
 const traversalHome=path.join(tmp,'traversal-home'); r=call(traversalHome,'import','--in',traversalZip); assert.equal(r.status,1); assert.ok(!fs.existsSync(path.join(traversalHome,'.agents/local')));
 // Symlinks in archive payload are rejected before checksum parsing or installation.
 const symlink=path.join(tmp,'symlink'); fs.mkdirSync(path.join(symlink,'private-assets/skills-private/demo'),{recursive:true});
 fs.writeFileSync(path.join(symlink,'private-assets','SHA256SUMS'),`${'0'.repeat(64)}  placeholder\n`);
 fs.symlinkSync(tmp,path.join(symlink,'private-assets','skills-private','demo','escape'));
 const symlinkZip=path.join(tmp,'symlink.zip'); r=spawnSync('zip',['-qr','-y',symlinkZip,'private-assets'],{cwd:symlink,encoding:'utf8'}); assert.equal(r.status,0);
 const symlinkHome=path.join(tmp,'symlink-home'); r=call(symlinkHome,'import','--in',symlinkZip); assert.equal(r.status,1); assert.match(r.stderr,/符号链接/); assert.ok(!fs.existsSync(path.join(symlinkHome,'.agents/local')));
 console.log('PASS private bundle input/path/symlink safety, export/import, exclude credentials, skip/force backup, tamper rejection');
} finally { fs.rmSync(tmp,{recursive:true,force:true}); }
