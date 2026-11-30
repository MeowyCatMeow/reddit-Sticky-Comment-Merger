import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, getServerPort } from '@devvit/web/server';
import * as h from './handlers';

/**
 * Every endpoint referenced in devvit.json. Devvit POSTs JSON and expects JSON
 * back. Bodies are typed by each handler, hence `any` here.
 */
const routes: Record<string, (body: any) => Promise<unknown>> = {
  '/internal/triggers/mod-action': h.onModAction,
  '/internal/triggers/comment-create': h.onCommentCreate,
  '/internal/triggers/comment-update': h.onCommentUpdate,
  '/internal/triggers/comment-delete': h.onCommentDelete,
  '/internal/menu/merge-now': h.menuMergeNow,
  '/internal/menu/stop': h.menuStop,
  '/internal/menu/include': h.menuInclude,
  '/internal/menu/exclude': h.menuExclude,
};

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body ?? {}));
}

const server = createServer(async (req, res) => {
  const path = (req.url ?? '').split('?')[0] ?? '';
  const handler = routes[path];
  if (!handler || req.method !== 'POST') {
    send(res, 404, { error: `No route for ${req.method} ${path}` });
    return;
  }
  try {
    const result = await handler(await readJson(req));
    send(res, 200, result ?? {});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[sticky-merger] ${path} failed: ${error instanceof Error ? error.stack : message}`);
    if (path.startsWith('/internal/menu/')) {
      send(res, 200, { showToast: `Sticky Merger hit an error: ${message}` });
    } else {
      // Answer 200 so a failing event isn't redelivered in a tight loop; it's logged above.
      send(res, 200, {});
    }
  }
});

server.on('error', (error) => console.error(`[sticky-merger] server error: ${error.stack ?? error.message}`));
server.listen(getServerPort());
