// Cloudflare Workers 自定义入口 —— wrangler.toml 的 main 指向本文件。
//
// OpenNext 生成的 .open-next/worker.js 只导出 fetch，而：
//   * Durable Object 类必须由入口 export 出去才会被注册；
//   * Cloudflare 的定时任务要在入口 export 一个 scheduled。
// 所以这里把 OpenNext 的 fetch 复用过来，再补上上面两样。
//
// 参考：https://opennext.js.org/cloudflare/howtos/custom-worker

// @ts-ignore 构建期由 opennextjs-cloudflare 生成
import openNextWorker from './.open-next/worker.js';
import type { DurableObjectNamespace, ExecutionContext } from './src/worker/cf-runtime';

// 转发 OpenNext 自带的具名导出（DOQueueHandler / DOShardedTagCache / BucketCachePurge）。
// 当前 open-next.config.ts 用的是 dummy 缓存/队列，暂时用不到；但一旦换成真缓存，
// 这些类必须在入口注册，所以这里原样转发。
// @ts-ignore 构建期由 opennextjs-cloudflare 生成
export * from './.open-next/worker.js';

export { WatchRoomHub } from './src/worker/watch-room-hub';

interface Env {
  WATCH_ROOM: DurableObjectNamespace;
  CRON_PASSWORD?: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// 网页端屏蔽（只留 OK影视 / TVBox 订阅接口）
// ---------------------------------------------------------------------------
// 这套部署只给 OK影视（TVBox 系）当订阅源用，网页界面（首页 / 登录 / 管理后台）
// 一律不对外开放：非白名单路径在这里直接返回 404，不进 Next.js、不查 D1。
//
// 白名单只覆盖订阅 JSON 和它指向的本机路径：
//   /api/tvbox/…    订阅 JSON（/api/tvbox/subscribe?token=…），以及 config 等子路径
//   /api/cms-proxy  订阅链接带 adFilter / yellowFilter 时，站点 api 会指向这里
//   /tvbox/…        订阅里 spider 指向的 custom_spider.jar 等静态资源
// 其余（/、/login、/admin、/api/auth/…、/_next/…、/socket.io/…）全部 404。
const GATE_PREFIXES = ['/api/tvbox', '/api/cms-proxy', '/tvbox'];
const GATE_METHODS = new Set(['GET', 'HEAD']);

/**
 * 归一化请求路径；任何可能被二次解析的写法（百分号编码、点段、反斜杠、空段）直接判死，
 * 避免 /api/tvbox/..%2flogin 这类绕过白名单的路径。
 */
function gatePath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.includes('//')) return null;
  if (decoded.includes('%')) return null;
  const segments = decoded.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..')) return null;
  return '/' + segments.join('/');
}

function isGateAllowed(request: Request, url: URL): boolean {
  if (!GATE_METHODS.has(request.method)) return false;
  const path = gatePath(url.pathname);
  if (!path) return false;
  return GATE_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(prefix + '/')
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (!isGateAllowed(request, url)) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=600',
          'X-Robots-Tag': 'noindex, nofollow',
        },
      });
    }

    // 观影室（/socket.io）属于网页端功能，已随网页界面一起关闭；
    // WatchRoomHub 仍照常导出，Durable Object 绑定与迁移不受影响。
    return openNextWorker.fetch(request, env, ctx);
  },

  // 定时任务：直接内部打一次 /api/cron/<password>。
  // wrangler.toml 里 CRON_WAIT_FOR_COMPLETION="true"，路由会等任务跑完再返回，
  // 所以这里 await（不要用 ctx.waitUntil —— 那是"先返回后台继续"的语义）。
  // 注意：这里是直接调 OpenNext，不经过上面的网页端白名单。
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    const password = env.CRON_PASSWORD || 'mtvpls';
    const url = new URL(`/api/cron/${password}`, 'https://internal.invalid');
    await openNextWorker.fetch(new Request(url), env, ctx);
  },
};
