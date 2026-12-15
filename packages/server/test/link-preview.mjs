import http from 'node:http';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { buildPreview, isPrivateIp, safeThumb } from '../src/link-preview.js';
// picture 1000x600 jpeg + png
const W=1000,H=600; const data=Buffer.alloc(W*H*4); for(let y=0;y<H;y++)for(let x=0;x<W;x++){const i=(y*W+x)*4;data[i]=x*255/W;data[i+1]=y*255/H;data[i+2]=128;data[i+3]=255;}
const jpg=jpeg.encode({width:W,height:H,data},90).data; const png=new PNG({width:W,height:H}); data.copy(png.data); const pngBuf=PNG.sync.write(png);
const srv=http.createServer((req,res)=>{
  if(req.url==='/page'){res.setHeader('content-type','text/html; charset=utf-8');res.end('<html><head><title>Тест &amp; страница</title><meta property="og:description" content="Описание"><meta property="og:image" content="/pic.jpg"></head><body>x</body></html>');}
  else if(req.url==='/pic.jpg'){res.setHeader('content-type','image/jpeg');res.end(jpg);}
  else if(req.url==='/pic.png'){res.setHeader('content-type','image/png');res.end(pngBuf);}
  else if(req.url==='/redir'){res.statusCode=302;res.setHeader('location','/pic.jpg');res.end();}
  else if(req.url==='/loop'){res.statusCode=302;res.setHeader('location','/loop');res.end();}
  else if(req.url==='/big'){res.setHeader('content-type','image/jpeg');res.setHeader('content-length','99999999');res.end(jpg);}
  else {res.statusCode=404;res.end();}
}).listen(0,'127.0.0.1');
await new Promise(r=>srv.on('listening',r)); const port=srv.address().port;
let fails=0; const ok=(c,m)=>{console.log((c?'✅':'❌')+' '+m); if(!c)fails++;};
// SSRF: 127.0.0.1 must be rejected → null
if (process.env.PRIZRAK_PREVIEW_ALLOW_LOCAL !== '1') ok((await buildPreview(`http://127.0.0.1:${port}/page`))===null,'localhost отвергнут (SSRF)');
ok(isPrivateIp('10.1.2.3')&&isPrivateIp('192.168.0.1')&&isPrivateIp('172.20.1.1')&&isPrivateIp('::1')&&isPrivateIp('::ffff:127.0.0.1')&&!isPrivateIp('8.8.8.8')&&!isPrivateIp('2a00:1450::1'),'isPrivateIp');
// to test the pipeline, monkeypatch dns: use hostname that resolves to 127.0.0.1 → still private. So test safeThumb + parse directly:
const th=safeThumb(jpg); ok(th&&th.mime==='image/jpeg'&&th.w===1000&&th.h===600&&th.tw===320&&th.th===192&&th.data.length>1000,'safeThumb jpeg → 320×192 '+(th&&th.data.length));
const tp=safeThumb(pngBuf); ok(tp&&tp.w===1000&&tp.tw===320,'safeThumb png');
ok(safeThumb(Buffer.from('RIFF\0\0\0\0WEBPVP8 ','ascii')).unsupported==='webp','webp → unsupported');
ok(safeThumb(Buffer.from('hello world!!'))===null,'мусор → null');
// decode thumb back and check a pixel gradient
const back=jpeg.decode(Buffer.from(th.data,'base64'),{useTArray:true}); ok(back.width===320&&back.data[0]<40&&back.data[(319)*4]>200,'эскиз декодируется, градиент сохранён');
// Полный HTTP-путь — на локальном сервере (только с PRIZRAK_PREVIEW_ALLOW_LOCAL=1, см. модуль)
if (process.env.PRIZRAK_PREVIEW_ALLOW_LOCAL === '1') {
  const base=`http://127.0.0.1:${port}`;
  const pg=await buildPreview(base+'/page'); ok(pg&&pg.title==='Тест & страница'&&pg.desc==='Описание'&&pg.image&&pg.image.w===1000,'html: og + картинка перекодирована '+JSON.stringify(pg&&{t:pg.title,i:!!pg.image}));
  const im=await buildPreview(base+'/pic.png'); ok(im&&im.kind==='image'&&im.title==='pic.png'&&im.image&&im.image.mime==='image/jpeg'&&/1000×600 · PNG/.test(im.desc),'прямая картинка png → карточка image '+(im&&im.desc));
  const rd=await buildPreview(base+'/redir'); ok(rd&&rd.kind==='image'&&rd.url.endsWith('/pic.jpg'),'редирект → картинка');
  ok((await buildPreview(base+'/loop'))===null,'бесконечный редирект → null');
  ok((await buildPreview(base+'/big'))===null,'content-length 99 МБ → null');
  ok((await buildPreview(base+'/nope'))===null,'404 → null');
  const t0=Date.now(); await buildPreview(base+'/pic.png'); ok(Date.now()-t0<5,'кэш: повтор мгновенно');
}
// 2.1.79: путь ПО ИМЕНИ ХОСТА (через наш lookup). Node ≥ 20 зовёт lookup с {all:true} — раньше тут всё падало
// (ERR_INVALID_IP_ADDRESS), а тесты по IP этого не видели. Имя → 127.0.0.1 через /etc/hosts (если доступно).
if (process.env.PRIZRAK_PREVIEW_ALLOW_LOCAL === '1') {
  const dns = await import('node:dns'); let hostOk = false; try { hostOk = (await dns.promises.lookup('pzt.example.com')).address === '127.0.0.1'; } catch {}
  if (hostOk) { const p = await buildPreview(`http://pzt.example.com:${port}/page`); ok(p && p.title, 'превью по имени хоста (lookup Node ≥ 20) — ' + JSON.stringify(p && p.title)); }
  else console.log('⚠️ пропуск: добавьте «127.0.0.1 pzt.example.com» в /etc/hosts для проверки пути по имени хоста');
}
srv.close(); console.log(fails?`FAILS ${fails}`:'ALL OK'); process.exit(fails?1:0);
