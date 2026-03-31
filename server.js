import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { fileURLToPath } from 'url';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const DEFAULT_MODEL = 'claude-sonnet-4-6';

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

function checkKey(res) {
  if (!process.env.ANTHROPIC_API_KEY) {
    res.status(500).json({ error: 'ANTHROPIC_API_KEY is not set. Copy .env.example to .env and add your key.' });
    return false;
  }
  return true;
}

// ── GET /api/models ────────────────────────────────────────
app.get('/api/models', async (req, res) => {
  if (!checkKey(res)) return;
  log('GET /api/models');
  try {
    const result = await client.models.list();
    const models = result.data.map(m => ({ id: m.id, display_name: m.display_name, created_at: m.created_at }));
    log('models fetched:', models.map(m => m.id).join(', '));
    res.json({ models });
  } catch (err) {
    log('ERROR /api/models:', err.status, err.message);
    res.status(err.status || 500).json({ error: err.message, status: err.status });
  }
});

// ── GET /api/test ──────────────────────────────────────────
// Minimal non-streaming message to isolate auth/tier issues
app.get('/api/test', async (req, res) => {
  if (!checkKey(res)) return;
  const model = req.query.model || DEFAULT_MODEL;
  log(`GET /api/test  model=${model}`);
  try {
    const result = await client.messages.create({
      model,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'say hi' }],
    });
    log('test OK:', JSON.stringify(result));
    res.json({ ok: true, result });
  } catch (err) {
    const body = { ok: false, status: err.status, message: err.message, error: err.error, headers: err.headers };
    log('test ERROR:', JSON.stringify(body));
    res.status(err.status || 500).json(body);
  }
});

// ── POST /api/chat ─────────────────────────────────────────
app.post('/api/chat', async (req, res) => {
  if (!checkKey(res)) return;

  const { messages, model = DEFAULT_MODEL, thinking = true } = req.body;

  const params = {
    model,
    max_tokens: thinking ? 16000 : 8096,
    messages,
    stream: true,
  };

  if (thinking) {
    params.thinking = { type: 'enabled', budget_tokens: 10000 };
  }

  log(`POST /api/chat  model=${model}  thinking=${thinking}  messages=${messages?.length}  max_tokens=${params.max_tokens}`);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const write = (data) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  let currentBlockType = null;
  let assistantContent = [];
  let currentBlockText = '';
  let currentBlockSignature = '';

  try {
    const stream = await client.messages.create(params);
    log('stream opened');

    for await (const event of stream) {
      switch (event.type) {
        case 'message_start':
          log('message_start  model:', event.message?.model, ' usage:', JSON.stringify(event.message?.usage));
          break;

        case 'content_block_start':
          currentBlockType = event.content_block.type;
          currentBlockText = '';
          currentBlockSignature = '';
          log(`block_start  type=${currentBlockType}`);
          write({ type: 'block_start', block_type: currentBlockType });
          break;

        case 'content_block_delta':
          if (event.delta.type === 'thinking_delta') {
            currentBlockText += event.delta.thinking;
            write({ type: 'thinking', text: event.delta.thinking });
          } else if (event.delta.type === 'text_delta') {
            currentBlockText += event.delta.text;
            write({ type: 'text', text: event.delta.text });
          } else if (event.delta.type === 'signature_delta') {
            currentBlockSignature += event.delta.signature;
          }
          break;

        case 'content_block_stop':
          log(`block_stop  type=${currentBlockType}  chars=${currentBlockText.length}`);
          if (currentBlockType === 'thinking') {
            assistantContent.push({ type: 'thinking', thinking: currentBlockText, signature: currentBlockSignature });
          } else if (currentBlockType === 'text') {
            assistantContent.push({ type: 'text', text: currentBlockText });
          }
          write({ type: 'block_stop', block_type: currentBlockType });
          currentBlockType = null;
          currentBlockText = '';
          currentBlockSignature = '';
          break;

        case 'message_delta':
          if (event.usage) {
            log('usage:', JSON.stringify(event.usage));
            write({ type: 'usage', input_tokens: event.usage.input_tokens, output_tokens: event.usage.output_tokens });
          }
          break;

        case 'message_stop':
          log('message_stop');
          write({ type: 'done', content: assistantContent });
          break;
      }
    }
  } catch (err) {
    log('ERROR /api/chat:', err.status, err.message, err.error ? JSON.stringify(err.error) : '');
    write({ type: 'error', message: err.message });
  } finally {
    res.end();
  }
});

app.listen(PORT, () => {
  log(`Claude Stream UI  →  http://localhost:${PORT}`);
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('  ⚠  ANTHROPIC_API_KEY not set — copy .env.example to .env\n');
  }
});
