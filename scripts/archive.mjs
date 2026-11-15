import {readdir,stat,readFile,writeFile} from 'node:fs/promises';
import {gzipSync} from 'node:zlib';
export async function archive(destination, paths, root='.') {
  const chunks=[];
  async function add(name){
    const path=`${root}/${name}`,info=await stat(path);
    if(info.isDirectory()){for(const file of (await readdir(path)).sort())await add(`${name}/${file}`);return;}
    if(Buffer.byteLength(name)>100)throw new Error('Archive path too long.');
    const body=await readFile(path),header=Buffer.alloc(512);
    const str=(value,offset,length)=>header.write(value,offset,length,'ascii');
    const oct=(value,offset,length)=>str(value.toString(8).padStart(length-1,'0')+'\0',offset,length);
    str(name,0,100);oct(0o644,100,8);oct(0,108,8);oct(0,116,8);oct(body.length,124,12);oct(0,136,12);str('        ',148,8);str('0',156,1);str('ustar\0',257,6);str('00',263,2);
    const sum=header.reduce((a,b)=>a+b,0);str(sum.toString(8).padStart(6,'0')+'\0 ',148,8);
    chunks.push(header,body,Buffer.alloc((512-body.length%512)%512));
  }
  for(const path of paths)await add(path);
  chunks.push(Buffer.alloc(1024));await writeFile(destination,gzipSync(Buffer.concat(chunks),{level:9}));
}
