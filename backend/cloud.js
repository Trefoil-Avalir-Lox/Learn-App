import { extname } from 'node:path';

const formats = {
  pdf: 'application/pdf', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav',
  webm: 'audio/webm', txt: 'text/plain', md: 'text/markdown', html: 'text/html'
};

export function mediaType(name) {
  return Object.hasOwn(formats, extname(name).slice(1).toLowerCase())
    ? formats[extname(name).slice(1).toLowerCase()] : undefined;
}

export class CloudModel {
  constructor({ key = process.env.OPENAI_API_KEY, model = process.env.LEARN_MODEL || 'gpt-4.1',
    audioModel = process.env.LEARN_AUDIO_MODEL || 'gpt-transcribe', request = fetch } = {}) {
    Object.assign(this, { key, model, audioModel, request });
    this.version = JSON.stringify([model, audioModel]);
  }

  async post(path, body, headers = {}) {
    if (!this.key) throw new Error('OPENAI_API_KEY fehlt.');
    const response = await this.request('https://api.openai.com/v1/' + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + this.key, ...headers },
      body, signal: AbortSignal.timeout(180000)
    });
    if (!response.ok) throw new Error('Cloud-Anfrage fehlgeschlagen (HTTP ' + response.status + ').');
    return response.json();
  }

  async material(name, bytes) {
    const type = mediaType(name);
    if (type.startsWith('audio/')) {
      const form = new FormData();
      form.set('model', this.audioModel);
      form.set('file', new Blob([bytes], { type }), name);
      const result = await this.post('audio/transcriptions', form);
      if (!result.text?.trim()) throw new Error('Kein Transkript erhalten.');
      return { type: 'input_text', text: result.text };
    }
    if (type.startsWith('text/')) return { type: 'input_text', text: Buffer.from(bytes).toString('utf8') };
    const data = 'data:' + type + ';base64,' + Buffer.from(bytes).toString('base64');
    if (type.startsWith('image/')) return { type: 'input_image', image_url: data, detail: 'high' };
    return { type: 'input_file', filename: name, file_data: data };
  }

  async generate(instructions, content, schema) {
    const result = await this.post('responses', JSON.stringify({
      model: this.model, store: false, instructions,
      input: [{ role: 'user', content }],
      text: { format: { type: 'json_schema', name: 'analysis', strict: true, schema } }
    }), { 'Content-Type': 'application/json' });
    if (result.status !== 'completed') throw new Error('Unvollständige Modellantwort.');
    const output = result.output.flatMap(item => item.content || [])
      .filter(part => part.type === 'output_text').map(part => part.text).join('');
    if (!output) throw new Error('Keine auswertbare Modellantwort.');
    return JSON.parse(output);
  }
}
