import { CloudModel, mediaType } from './cloud.js';
import { slideText } from './slides.js';

async function prepare(name, bytes) {
  const mimeType = mediaType(name);
  if (name.toLowerCase().endsWith('.ppt')) throw new Error('Bitte ' + name + ' als PPTX oder PDF exportieren.');
  if (name.toLowerCase().endsWith('.pptx')) return { text: await slideText(bytes) };
  if (mimeType.startsWith('text/')) return { text: Buffer.from(bytes).toString('utf8') };
  return { mimeType, data: Buffer.from(bytes).toString('base64') };
}

async function postJson(request, url, headers, body) {
  const response = await request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(180000)
  });
  if (!response.ok) throw new Error('Cloud-Anfrage fehlgeschlagen (HTTP ' + response.status + ').');
  return response.json();
}

class AnthropicModel {
  constructor(key, model, request) {
    Object.assign(this, { key, model, request });
    this.version = JSON.stringify(['anthropic', model, 'v1']);
  }
  async material(name, bytes) {
    if (mediaType(name).startsWith('audio/')) throw new Error('Für Claude bitte ein Transkript von ' + name + ' hochladen oder einen Audio-Anbieter wählen.');
    const part = await prepare(name, bytes);
    if ('text' in part) return { type: 'text', text: part.text };
    return { type: part.mimeType === 'application/pdf' ? 'document' : 'image',
      source: { type: 'base64', media_type: part.mimeType, data: part.data } };
  }
  async generate(system, content, schema) {
    if (!this.key) throw new Error('ANTHROPIC_API_KEY fehlt.');
    const result = await postJson(this.request, 'https://api.anthropic.com/v1/messages', {
      'x-api-key': this.key, 'anthropic-version': '2023-06-01'
    }, {
      model: this.model, system, max_tokens: 16384,
      messages: [{ role: 'user', content: content.map(p => p.type === 'input_text' ? { type: 'text', text: p.text } : p) }],
      output_config: { format: { type: 'json_schema', schema } }
    });
    if (result.stop_reason !== 'end_turn') throw new Error('Unvollständige Claude-Antwort: ' + result.stop_reason);
    return JSON.parse(result.content.filter(p => p.type === 'text').map(p => p.text).join(''));
  }
}

class GoogleModel {
  constructor(key, model, request) {
    Object.assign(this, { key, model, request });
    this.version = JSON.stringify(['google', model, 'v1']);
  }
  async material(name, bytes) {
    const part = await prepare(name, bytes);
    if ('text' in part) return part;
    if (part.mimeType === 'audio/mp4') part.mimeType = 'audio/m4a';
    return { inlineData: part };
  }
  async generate(system, content, schema) {
    if (!this.key) throw new Error('GEMINI_API_KEY oder GOOGLE_API_KEY fehlt.');
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(this.model) + ':generateContent';
    const result = await postJson(this.request, url, { 'x-goog-api-key': this.key }, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: content.map(p => p.type === 'input_text' ? { text: p.text } : p) }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema }
    });
    const candidate = result.candidates?.[0];
    if (candidate?.finishReason !== 'STOP') throw new Error('Unvollständige Gemini-Antwort: ' +
      (candidate?.finishReason || result.promptFeedback?.blockReason || 'keine Ausgabe'));
    return JSON.parse(candidate.content.parts.filter(p => !p.thought && p.text).map(p => p.text).join(''));
  }
}

export function createProvider(env = process.env, request = fetch) {
  switch (env.LEARN_PROVIDER || 'openai') {
    case 'openai': return new CloudModel({ key: env.OPENAI_API_KEY, model: env.LEARN_MODEL, audioModel: env.LEARN_AUDIO_MODEL, request });
    case 'anthropic': return new AnthropicModel(env.ANTHROPIC_API_KEY, env.LEARN_MODEL || 'claude-sonnet-5-5', request);
    case 'google': return new GoogleModel(env.GEMINI_API_KEY || env.GOOGLE_API_KEY, env.LEARN_MODEL || 'gemini-3.8-flash', request);
    default: throw new Error('LEARN_PROVIDER muss openai, anthropic oder google sein.');
  }
}
