// Ist bei einem nächtlich bearbeiteten Podcast eine neue Folge da? (hb=true/false)
import { readFile, appendFile } from 'node:fs/promises';

const lies = async (p) => JSON.parse(await readFile(p, 'utf8'));
const { nachts = [] } = await lies('data/werbefrei.json');
const { podcasts } = await lies('data/config.json');
const { episodes = {} } = await lies('data/analysis.json');
let neu = false;
for (const p of podcasts.filter((x) => nachts.includes(x.id))) {
  const xml = await (await fetch(p.feed)).text();
  const item = /<item[\s\S]*?<\/item>/i.exec(xml)?.[0] || '';
  const guid = (/<guid[^>]*>([\s\S]*?)<\/guid>/i.exec(item)?.[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').trim();
  const da = episodes[guid]?.clean?.url?.startsWith('r2:');
  console.log(`${p.name}: ${da ? 'schon fertig' : 'neue Folge'}`);
  if (!da) neu = true;
}
await appendFile(process.env.GITHUB_OUTPUT, `hb=${neu}\n`);
