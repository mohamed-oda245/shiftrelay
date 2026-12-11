// Local HTTP file server used by open-agentic tests to emulate the second origin.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(new URL('../../../../shiftrelay-caller/', import.meta.url).pathname);
const mime = { '.html':'text/html; charset=utf-8', '.json':'application/json; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8' };
export async function serveCaller(port=8216) {
 const server=createServer(async(req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','*');
  const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
  let file=path.resolve(root,'.'+pathname);
  if(!file.startsWith(root)) {res.writeHead(403).end();return}
  try{const bytes=await readFile(file);res.setHeader('Content-Type',mime[path.extname(file)]||'application/octet-stream');res.writeHead(200).end(bytes)}catch{res.writeHead(404).end('Not found')}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'0.0.0.0',resolve)});
 return { server, url: `http://127.0.0.1:${port}` };
}
