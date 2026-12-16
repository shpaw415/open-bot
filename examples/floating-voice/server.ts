const bundle = process.env.OPEN_BOT_PAGE_UI
const page = bundle ? () => new Response(Bun.file(bundle), {
  headers: { 'content-type': 'text/html; charset=utf-8' },
}) : (await import('./index.html')).default

Bun.serve({
  port: Number(process.env.OPEN_BOT_PAGE_PORT ?? 4740),
  routes: { '/': page, '/floating': page, '/transcript': page, '/healthz': () => new Response('ok') },
  fetch: () => new Response('Not found', {status: 404}),
})
