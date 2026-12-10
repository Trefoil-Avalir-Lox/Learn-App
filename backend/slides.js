import { posix } from 'node:path';
import { text } from 'node:stream/consumers';
import yauzl from 'yauzl';
import { XMLParser } from 'fast-xml-parser';

const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, parseTagValue: false, trimValues: false });

function* elements(nodes, tag) {
  for (const node of nodes) {
    if (Object.hasOwn(node, tag)) yield node;
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) yield* elements(value, tag);
    }
  }
}

export async function slideText(bytes) {
  const zip = await yauzl.fromBufferPromise(Buffer.from(bytes));
  const slides = new Map();
  const targets = new Map();
  let order = [];
  let total = 0;
  try {
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (name !== 'ppt/presentation.xml' && name !== 'ppt/_rels/presentation.xml.rels' &&
          !/^ppt\/slides\/[^/]+\.xml$/.test(name)) continue;
      total += entry.uncompressedSize;
      if (total > 24_000_000) throw new Error('Entpackte Folien zu groß. Bitte Präsentation aufteilen.');
      const xml = await text(await zip.openReadStreamPromise(entry));
      if (/<!DOCTYPE/i.test(xml)) throw new Error('Unerwartete XML-Deklaration in der Präsentation.');
      const nodes = parser.parse(xml);
      if (name === 'ppt/presentation.xml') {
        order = [...elements(nodes, 'p:sldId')].map(node => node[':@']['@_r:id']);
      } else if (name.endsWith('.rels')) {
        for (const node of elements(nodes, 'Relationship')) {
          const attrs = node[':@'];
          targets.set(attrs['@_Id'], posix.resolve('/ppt', attrs['@_Target']).slice(1));
        }
      } else {
        const paragraphs = [...elements(nodes, 'a:p')].map(p =>
          [...elements(p['a:p'], 'a:t')].map(t => t['a:t'].map(run => run['#text'] || '').join('')).join(''));
        slides.set(name, paragraphs.join('\n').trim());
      }
    }
  } finally {
    zip.close();
  }
  if (!order.length || order.some(id => !slides.has(targets.get(id))))
    throw new Error('Folienstruktur unlesbar. Bitte als PDF exportieren.');
  const contents = order.map(id => slides.get(targets.get(id)));
  if (!contents.some(Boolean)) throw new Error('Kein Folientext gefunden. Bitte als PDF exportieren.');
  return contents.map((body, i) => 'Folie ' + (i + 1) + '\n' + (body || '[Kein Folientext]')).join('\n\n');
}
