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

app.post('/api/chat', async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) {
    res.status(500).json({ error: 'ANTHROPIC_API_KEY is not set. Copy .env.example to .env and add your key.' });
    return;
  }

  const { messages, model = 'claude-sonnet-4-6', thinking = true } = req.body;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const write = (data) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  // Build params — thinking requires max_tokens > budget_tokens
  const params = {
    model,
    max_tokens: thinking ? 16000 : 8096,
    messages,
    stream: true,
  };

  if (thinking) {
    params.thinking = { type: 'enabled', budget_tokens: 10000 };
  }

  let currentBlockType = null;
  let assistantContent = [];   // accumulate full content for history
  let currentBlockText = '';

  try {
    const stream = await client.messages.create(params);

    for await (const event of stream) {
      switch (event.type) {
        case 'content_block_start':
          currentBlockType = event.content_block.type;
          currentBlockText = '';
          write({ type: 'block_start', block_type: currentBlockType });
          break;

        case 'content_block_delta':
          if (event.delta.type === 'thinking_delta') {
            currentBlockText += event.delta.thinking;
            write({ type: 'thinking', text: event.delta.thinking });
          } else if (event.delta.type === 'text_delta') {
            currentBlockText += event.delta.text;
            write({ type: 'text', text: event.delta.text });
          }
          break;

        case 'content_block_stop':
          if (currentBlockType === 'thinking') {
            assistantContent.push({ type: 'thinking', thinking: currentBlockText });
          } else if (currentBlockType === 'text') {
            assistantContent.push({ type: 'text', text: currentBlockText });
          }
          write({ type: 'block_stop', block_type: currentBlockType });
          currentBlockType = null;
          currentBlockText = '';
          break;

        case 'message_delta':
          if (event.usage) {
            write({ type: 'usage', input_tokens: event.usage.input_tokens, output_tokens: event.usage.output_tokens });
          }
          break;

        case 'message_stop':
          write({ type: 'done', content: assistantContent });
          break;
      }
    }
  } catch (err) {
    write({ type: 'error', message: err.message });
  } finally {
    res.end();
  }
});

app.listen(PORT, () => {
  console.log(`\n  Claude Stream UI  →  http://localhost:${PORT}\n`);
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('  ⚠  ANTHROPIC_API_KEY not set — copy .env.example to .env\n');
  }
});
