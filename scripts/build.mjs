import {build} from 'esbuild'
import {mkdir,readFile,writeFile,readdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
process.chdir(fileURLToPath(new URL('..',import.meta.url)))
await mkdir('lib',{recursive:true})
const acpOnly=process.argv.includes('--acp-only')
const common={bundle:true,charset:'utf8',target:'node24',platform:'node',format:'esm',packages:'external',legalComments:'inline'}
await build({...common, entryPoints:['src/acp-host.ts'],outfile:'lib/acp-host.js'})
if(!acpOnly){
 await build({...common,entryPoints:['src/index.ts','src/cli.ts'],outdir:'lib'})
 const css=(await Promise.all((await readdir('src/client')).filter(n=>n.endsWith('.css')).sort().map(n=>readFile('src/client/'+n,'utf8')))).join('\n')
 const {name}=JSON.parse(await readFile('package.json','utf8'))
 const render=await build({bundle:true,charset:'utf8',target:'es2023',entryPoints:['src/client/index.tsx'],write:false,
   format:'cjs',platform:'browser',jsx:'automatic',external:['@deepseek-ai/*','react','react-dom'],define:{__BRIDGE_CSS__:JSON.stringify(css)}})
 const wrapper='window.__ModuleLoader__.load({id:'+JSON.stringify(name)+',factory:(require)=>{var module={exports:{}};var exports=module.exports;\n'+render.outputFiles[0].text+'\nreturn module.exports;}});\n'
 await writeFile('lib/client.js',wrapper)
}

