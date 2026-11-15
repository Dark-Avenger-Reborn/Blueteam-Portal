import {build} from 'esbuild';
import {mkdir,cp,rm,readFile} from 'node:fs/promises';
import {archive} from './archive.mjs';
await rm('dist',{recursive:true,force:true});await mkdir('dist',{recursive:true});
await cp('public','dist',{recursive:true});
await build({entryPoints:['src/app.js'],bundle:true,minify:true,format:'esm',target:['es2022'],outfile:'dist/app.js',plugins:[{
  name:'novnc-compatibility',
  setup(builder){
    builder.onLoad({filter:/@novnc[\\/]novnc[\\/]lib[\\/]util[\\/]browser\.js$/},async({path})=>{
      const original=await readFile(path,'utf8');
      const probe='await _checkWebCodecsH264DecodeSupport()';
      if(!original.includes(probe))throw new Error('Review the noVNC codec compatibility workaround after upgrading.');
      // The 1.6 npm CJS package contains a top-level await. Disable optional
      // WebCodecs H.264; all standard QEMU VNC encodings remain available.
      return {contents:original.replace(probe,'false'),loader:'js'};
    });
    builder.onLoad({filter:/@novnc[\\/]novnc[\\/]lib[\\/]util[\\/]cursor\.js$/},async({path})=>{
      const original=await readFile(path,'utf8');
      const hideCursor="this._target.style.cursor = 'none';";
      const emptyImage='if (w === 0 || h === 0) {';
      if(!original.includes(hideCursor) || !original.includes(emptyImage)) {
        throw new Error('Review the noVNC local cursor support after upgrading.');
      }
      // Allow the portal to show a local pointer when the guest draws its
      // pointer into the framebuffer. Preserve visible VNC cursor images.
      const contents=original
        .replace(hideCursor,"this._target.style.cursor = 'var(--lockdown-local-cursor, none)';")
        .replace(emptyImage,'if (w === 0 || h === 0 || !rgba.some((value, index) => index % 4 === 3 && value !== 0)) {');
      return {contents,loader:'js'};
    });
  }
}]});
await cp('node_modules/@novnc/novnc/docs','dist/novnc-licenses',{recursive:true});
await archive('dist/lockdown-server.tar.gz',['README.md','.env.example','package.json','package-lock.json','public','src','server','scripts','tests']);
console.log('Built Lockdown portal in dist/.');
