import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

const envFile = await readFile('.env', 'utf8').catch(() => '');
for (const line of envFile.split(/\r?\n/)) {
  const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
}

const PORT = Number(process.env.PORT || 3000);
const DIFY_BASE = (process.env.DIFY_API_BASE || 'https://api.dify.ai/v1').replace(/\/$/, '');
const DIFY_KEY = process.env.DIFY_API_KEY;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let length = 0;
    req.on('data', chunk => {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) { reject(new Error('上传图片超过 3 MB 限制')); req.destroy(); return; }
      parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

function parseMultipart(body, contentType) {
  const boundary = contentType.match(/boundary=([^;]+)/i)?.[1];
  if (!boundary) throw new Error('无效的上传格式');
  const marker = Buffer.from(`--${boundary}`);
  const start = body.indexOf(marker);
  const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), start);
  const header = body.subarray(start + marker.length + 2, headerEnd).toString();
  const contentStart = headerEnd + 4;
  const contentEnd = body.indexOf(marker, contentStart) - 2;
  const file = body.subarray(contentStart, contentEnd);
  const filename = header.match(/filename="([^\"]+)"/i)?.[1] || 'product.jpg';
  const mime = header.match(/content-type:\s*([^\r\n]+)/i)?.[1] || 'image/jpeg';
  return { file, filename, mime };
}

async function difyFetch(path, options) {
  if (!DIFY_KEY) throw new Error('服务端尚未配置 DIFY_API_KEY');
  const response = await fetch(`${DIFY_BASE}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${DIFY_KEY}`, ...(options.headers || {}) }
  });
  if (!response.ok) {
    const body = await response.text();
    if (response.status >= 500 || /Gateway time-out|<html/i.test(body)) {
      throw new Error('Dify 服务暂时超时，生成任务没有完成。请稍后重新生成。');
    }
    throw new Error(body || `Dify 请求失败（${response.status}）`);
  }
  return response;
}

async function uploadToDify({ file, filename, mime, user }) {
  const form = new FormData();
  form.append('file', new Blob([file], { type: mime }), filename);
  form.append('user', user);
  const result = await difyFetch('/files/upload', { method: 'POST', body: form });
  return result.json();
}

function messageFor({ ratio, scene, count }) {
  const sceneText = { both: '纯商品展示场景与人机交互场景都需要', product: '仅纯商品展示场景', interaction: '仅人机交互场景' }[scene];
  return `请基于上传的商品图生成 ${count} 张高品质电商商品图。画面比例：${ratio}。场景要求：${sceneText}。保持商品外观、材质、颜色、Logo 和结构准确，输出每张生成图片的可访问 URL。`;
}

function extractUrls(payload) {
  const text = [payload.answer, payload.message, JSON.stringify(payload.metadata || {})].filter(Boolean).join('\n');
  const found = text.match(/https?:\/\/[^\s)\]"']+\.(?:png|jpe?g|webp)(?:\?[^\s)\]"']*)?/gi) || [];
  return [...new Set(found)];
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/api/health') return json(res, 200, { configured: Boolean(DIFY_KEY) });
    if (req.method === 'GET' && req.url.startsWith('/api/download?')) {
      const imageUrl = new URL(new URL(req.url, 'http://localhost').searchParams.get('url'));
      if (imageUrl.protocol !== 'https:' || imageUrl.hostname !== 'upload.dify.ai' || !imageUrl.pathname.startsWith('/files/')) return json(res, 400, { error: '不支持的图片地址' });
      const response = await fetch(imageUrl, { redirect: 'error' });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error('图片下载失败或链接已过期');
      res.writeHead(200, { 'content-type': response.headers.get('content-type'), 'content-disposition': 'attachment; filename="product-image.png"', 'cache-control': 'no-store' });
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/generate') {
      const body = await readBody(req);
      const { file, filename, mime } = parseMultipart(body, req.headers['content-type'] || '');
      if (!mime.startsWith('image/')) throw new Error('请上传图片文件');
      const ratio = req.headers['x-ratio'] || '1:1';
      const scene = req.headers['x-scene'] || 'both';
      const count = Math.min(4, Math.max(1, Number(req.headers['x-count'] || 2)));
      const user = `product-agent-${crypto.randomUUID()}`;
      const upload = await uploadToDify({ file, filename, mime, user });
      const chat = await difyFetch('/chat-messages', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: messageFor({ ratio, scene, count }), inputs: { ratio, scene: { both: '两者种都要', product: '纯商品展示场景', interaction: '人机交互场景' }[scene], count, product_image: { type: 'image', transfer_method: 'local_file', upload_file_id: upload.id } }, response_mode: 'streaming', user })
      });
      let answer = '', buffer = '', ended = false;
      const decoder = new TextDecoder();
      for await (const chunk of chat.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          let event; try { event = JSON.parse(line.slice(5).trim()); } catch { continue; }
          if (event.event === 'error') throw new Error(event.message || 'Dify 生成失败');
          if (event.event === 'message' || event.event === 'agent_message') answer += event.answer || '';
          if (event.event === 'message_replace') answer = event.answer || '';
          if (event.event === 'message_end') ended = true;
        }
      }
      if (!ended) throw new Error('Dify 连接中断，未收到完整生成结果');
      const result = { answer };
      return json(res, 200, { answer: result.answer || '', images: extractUrls(result), messageId: result.message_id });
    }
    const pathname = req.url === '/' ? '/index.html' : req.url.split('?')[0];
    if (!/^\/[\w./-]+$/.test(pathname)) return json(res, 404, { error: 'Not found' });
    const data = await readFile(join(process.cwd(), 'public', pathname));
    res.writeHead(200, { 'content-type': MIME[extname(pathname)] || 'application/octet-stream' });
    res.end(data);
  } catch (error) {
    json(res, 500, { error: error.message || '生成服务暂时不可用' });
  }
});
server.listen(PORT, () => console.log(`Product Visual Agent: http://localhost:${PORT}`));
