// Installed before any studio import. Every request is answered locally or fails closed.
import fs from 'node:fs';
if (process.env.TEST_WATCH_PARTIAL) {
  const createWriteStream = fs.createWriteStream;
  fs.createWriteStream = function(file, ...args) {
    const stream = createWriteStream.call(this, file, ...args);
    if (String(file).endsWith('.part')) {
      const write = stream.write;
      stream.write = function(chunk, encoding, callback) {
        if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
        return write.call(this, chunk, encoding, error => {
          callback?.(error);
          if (!error) process.send({ event: 'partial' });
        });
      };
    }
    return stream;
  };
}
let next = 0;
const pending = new Map();
process.on('message', m => { if (m?.reply) { pending.get(m.reply)?.(m); pending.delete(m.reply); } });
const ask = (event) => new Promise(resolve => { const id = ++next; pending.set(id, resolve); process.send({ event, id }); });
const json = value => Response.json(value);
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const method = (init.method ?? 'GET').toUpperCase();
  if (u.host === 'api.elevenlabs.io' && u.pathname === '/v1/models') return json([{ model_id: 'eleven_flash_v2_5', can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }]);
  if (u.host === 'api.minimax.io' && u.pathname === '/v2/video_generation' && method === 'POST') {
    await ask('create'); return json({ task_id: 'task-1' });
  }
  if (u.host === 'api.minimax.io' && u.pathname === '/v2/query/video_generation/task-1') {
    await ask('poll'); return json({ task: { id: 'task-1', model: 'MiniMax-H3', status: 'succeeded', content: { url: 'https://cdn.test/output.mp4' }, resolution: '768P', duration: 5, usage: { total_seconds: 5, input_seconds: 0, output_seconds: 5, input_image_count: 0 } } });
  }
  if (u.host === 'cdn.test' && u.pathname === '/output.mp4') {
    const data = fs.readFileSync(process.env.TEST_VIDEO);
    const response = await ask('download');
    if (response.partial) {
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(data.subarray(0, Math.floor(data.length / 2))); } }));
    }
    return new Response(data);
  }
  if (u.host === 'api.elevenlabs.io' && u.pathname.startsWith('/v1/text-to-speech/') && method === 'POST') {
    await ask('tts'); return new Response(fs.readFileSync(process.env.TEST_AUDIO), { headers: { 'content-type': 'audio/mpeg', 'request-id': 'request-1' } });
  }
  if (u.host === 'api.elevenlabs.io' && u.pathname === '/v1/history') {
    await ask('history'); return json({ history: [], has_more: false });
  }
  throw new Error(`Unmocked request blocked: ${method} ${u.href}`);
};


