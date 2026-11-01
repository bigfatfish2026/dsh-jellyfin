/**
 * dsh-jellyfin — 用普通用户权限的 Jellyfin API，把「看库 / 搜片 / 取播放地址 / 收藏已看」做成工具
 *
 * 只覆盖不需要管理员的接口（普通账号实测 200 的那些）：
 *   /UserViews、/Items（含 Latest/Counts/Filters/Similar）、/Shows/{id}/Seasons|Episodes、
 *   /Shows/NextUp、/Users/{id}/Items/Resume、/Search/Hints、/Items/{id}/PlaybackInfo、
 *   /UserFavoriteItems、/UserPlayedItems
 * 库扫描、元数据刷新、计划任务、设备、插件这些一律要管理员，这里不做。
 */
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { JellyfinClient, itemSummary, viewsSummary } from './jf.js';

export const name = 'dsh-jellyfin';
export const inject = ['tools'];

export const Config = z.object({
  baseUrl: z.string().default('https://jellyfin.cerallin.top'),
  username: z.string().default(''),
  credentialFile: z.string().default(''),
  usernameKey: z.string().default('JELLYFIN_USERNAME'),
  passwordKey: z.string().default('JELLYFIN_PASSWORD'),
  password: z.string().default(''),
  apiKey: z.string().default(''),
  deviceId: z.string().default('7f3a1c2e-0000-4000-8000-00000000c0de'),
  timeoutMs: z.number().step(500).min(1000).default(10000),
});

const errText = (err) => (err && err.message ? err.message : String(err));

export function apply(ctx, config) {
  const cfg = { ...config };
  let client = null;
  const jf = () => (client ??= new JellyfinClient(cfg));

  // ── 1. 库列表 ────────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'jellyfin_library',
      description:
        '列出 Jellyfin 上能看的媒体库（电影/番剧等）和各自的条目数。问「有几个库 / 库里有什么类型 / 有多少片」时用。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            libraries: { type: 'array' },
            counts: { type: 'object', additionalProperties: true },
            error: { type: 'string' },
          },
        },
        render: (_a, v) =>
          v.ok
            ? [
                {
                  type: 'text',
                  text:
                    `Jellyfin 有 ${v.libraries.length} 个库：` +
                    v.libraries.map((l) => `${l.name}（${l.collectionType || '未标类型'}）`).join('、'),
                },
              ]
            : [{ type: 'text', text: `没读到库：${v.error}` }],
      },
      async execute() {
        try {
          const c = jf();
          const [views, counts] = await Promise.all([
            c.get('/UserViews', { userId: c.userId || undefined }),
            c.get('/Items/Counts').catch(() => null),
          ]);
          return {
            ok: true,
            libraries: viewsSummary(views?.Items),
            counts: counts
              ? {
                  movies: counts.MovieCount ?? null,
                  series: counts.SeriesCount ?? null,
                  episodes: counts.EpisodeCount ?? null,
                  songs: counts.SongCount ?? null,
                  total: counts.ItemCount ?? null,
                }
              : {},
          };
        } catch (err) {
          return { ok: false, libraries: [], counts: {}, error: errText(err) };
        }
      },
    }),
  );

  // ── 2. 条目查询 / 搜索 ──────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'jellyfin_items',
      description:
        '查 Jellyfin 的条目：按库列、按关键词搜索、取最近入库、按类型筛。参数可组合。问「番剧前几个是什么 / 搜一下 xx / 最近加了什么」时用。',
      parameters: {
        parentId: { type: 'string', description: '限定在某库或某部剧下（库 id 从 jellyfin_library 拿）' },
        searchTerm: { type: 'string', description: '搜索关键词，片名/人名都行' },
        types: {
          type: 'string',
          description: '条目类型，逗号分隔：Movie,Series,Episode,Video,Audio。不填就全类型',
        },
        sortBy: { type: 'string', description: '排序字段，默认 DateCreated（入库时间）' },
        sortOrder: { type: 'string', description: 'Descending 或 Ascending，默认 Descending' },
        limit: { type: 'number', description: '返回条数，默认 20，最多 100' },
        recursive: { type: 'boolean', description: '是否递归子项，默认 true' },
        filters: { type: 'string', description: '附加过滤，如 IsUnplayed / IsPlayed / IsFavorite' },
        includeOverview: { type: 'boolean', description: 'true 时顺带返回简介，默认 false' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            total: { type: 'number' },
            items: { type: 'array' },
            error: { type: 'string' },
          },
        },
        render: (_a, v) => {
          if (!v.ok) return [{ type: 'text', text: `查询失败：${v.error}` }];
          if (!v.items.length) return [{ type: 'text', text: '一条都没搜到。' }];
          const lines = v.items.map((i, n) => {
            const bits = [i.name];
            if (i.series) bits.push(`《${i.series}》`);
            if (i.season != null && i.episode != null) bits.push(`S${i.season}E${i.episode}`);
            if (i.year) bits.push(String(i.year));
            return `${n + 1}. ${bits.join(' ')}`;
          });
          return [{ type: 'text', text: `共 ${v.total} 条，取前 ${v.items.length}：\n${lines.join('\n')}` }];
        },
      },
      async execute(args = {}) {
        try {
          const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
          const fields = ['ProductionYear', 'ChildCount', 'RecursiveItemCount', 'MediaSources'];
          if (args.includeOverview) fields.push('Overview');
          const data = await jf().get('/Items', {
            parentId: args.parentId,
            searchTerm: args.searchTerm,
            includeItemTypes: args.types,
            sortBy: args.sortBy || 'DateCreated',
            sortOrder: args.sortOrder || 'Descending',
            limit,
            recursive: args.recursive === false ? 'false' : 'true',
            filters: args.filters,
            fields: fields.join(','),
            userId: jf().userId || undefined,
          });
          const items = (data?.Items || []).map((i) => {
            const s = itemSummary(i);
            if (args.includeOverview && i.Overview) s.overview = String(i.Overview).slice(0, 300);
            return s;
          });
          return { ok: true, total: Number(data?.TotalRecordCount || items.length), items };
        } catch (err) {
          return { ok: false, total: 0, items: [], error: errText(err) };
        }
      },
    }),
  );

  // ── 3. 单条详情 ──────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'jellyfin_item',
      description: '取 Jellyfin 单个条目的详情：简介、时长、评分、演职员、播放状态。问「这剧讲什么的 / 这集多长」时用。',
      parameters: {
        itemId: { type: 'string', required: true, description: '条目 id' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            item: { type: 'object', additionalProperties: true },
            error: { type: 'string' },
          },
        },
        render: (_a, v) =>
          v.ok
            ? [
                {
                  type: 'text',
                  text: `${v.item.name}${v.item.year ? `（${v.item.year}）` : ''}｜${v.item.type}${
                    v.item.runtimeMin ? `｜${v.item.runtimeMin} 分钟` : ''
                  }${v.item.overview ? `\n${String(v.item.overview).slice(0, 200)}` : ''}`,
                },
              ]
            : [{ type: 'text', text: `取不到：${v.error}` }],
      },
      async execute(args = {}) {
        try {
          const i = await jf().get(`/Items/${encodeURIComponent(String(args.itemId || ''))}`, {
            userId: jf().userId || undefined,
          });
          const s = itemSummary(i);
          if (i?.Overview) s.overview = String(i.Overview).slice(0, 1200);
          if (Array.isArray(i?.Genres) && i.Genres.length) s.genres = i.Genres.slice(0, 8).map(String);
          if (Array.isArray(i?.Studios) && i.Studios.length) s.studios = i.Studios.slice(0, 4).map((x) => String(x?.Name || ''));
          if (Array.isArray(i?.People) && i.People.length) {
            s.people = i.People.slice(0, 12).map((p) => ({ name: String(p?.Name || ''), role: String(p?.Role || p?.Type || '') }));
          }
          return { ok: true, item: s };
        } catch (err) {
          return { ok: false, item: {}, error: errText(err) };
        }
      },
    }),
  );

  // ── 4. 季 / 集 ──────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'jellyfin_episodes',
      description: '列一部剧的所有季和集（可按季过滤），带集号和播放进度。问「这剧有几集 / 最新一集是哪集」时用。',
      parameters: {
        seriesId: { type: 'string', required: true, description: '剧（Series）的 id' },
        season: { type: 'number', description: '只看某一季，不填就是全部' },
        limit: { type: 'number', description: '最多返回多少集，默认 50' },
        newestFirst: { type: 'boolean', description: 'true = 按入库时间倒序（默认 false，按集号升序）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            seasons: { type: 'array' },
            episodes: { type: 'array' },
            error: { type: 'string' },
          },
        },
        render: (_a, v) => {
          if (!v.ok) return [{ type: 'text', text: `取不到：${v.error}` }];
          if (!v.episodes.length) return [{ type: 'text', text: '这部剧下面一集都没有。' }];
          const lines = v.episodes.map((e) => `S${e.season ?? '?'}E${e.episode ?? '?'} ${e.name}${e.played ? ' ✓' : ''}`);
          return [{ type: 'text', text: `共 ${v.episodes.length} 集：\n${lines.join('\n')}` }];
        },
      },
      async execute(args = {}) {
        try {
          const c = jf();
          const sid = encodeURIComponent(String(args.seriesId || ''));
          const seasons = await c.get(`/Shows/${sid}/Seasons`, { userId: c.userId || undefined }).catch(() => null);
          const data = await c.get(`/Shows/${sid}/Episodes`, {
            userId: c.userId || undefined,
            season: args.season,
            limit: Math.max(1, Math.min(200, Number(args.limit) || 50)),
            sortBy: args.newestFirst ? 'DateCreated' : 'ParentIndexNumber,IndexNumber',
            sortOrder: args.newestFirst ? 'Descending' : 'Ascending',
            fields: 'Overview',
          });
          return {
            ok: true,
            seasons: (seasons?.Items || []).map((s) => ({
              id: String(s.Id || ''),
              name: String(s.Name || ''),
              index: s.IndexNumber != null ? Number(s.IndexNumber) : null,
              episodes: s.ChildCount != null ? Number(s.ChildCount) : null,
            })),
            episodes: (data?.Items || []).map(itemSummary),
          };
        } catch (err) {
          return { ok: false, seasons: [], episodes: [], error: errText(err) };
        }
      },
    }),
  );

  // ── 5. 播放地址 ─────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'jellyfin_playback',
      description:
        '拿某个条目/集的播放信息：原片直链、按高度或码率转码的流地址、容器与分辨率。要下载或投屏时用。',
      parameters: {
        itemId: { type: 'string', required: true, description: '条目或剧集 id' },
        maxHeight: { type: 'number', description: '转码限高，比如 320 / 480 / 720；不填就按原片尽力' },
        maxBitrate: { type: 'number', description: '转码码率上限，单位 bps，比如 400000' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            mediaSourceId: { type: 'string' },
            container: { type: 'string' },
            width: { type: 'number' },
            height: { type: 'number' },
            runtimeMin: { type: 'number' },
            directPath: { type: 'string' },
            streamPath: { type: 'string' },
            streamUrl: { type: 'string' },
            note: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_a, v) =>
          v.ok
            ? [
                {
                  type: 'text',
                  text: `${v.container}${v.height ? ` ${v.width}x${v.height}` : ''}${v.runtimeMin ? `｜${v.runtimeMin} 分钟` : ''}\n直链：${v.directPath}\n转码：${v.streamPath}`,
                },
              ]
            : [{ type: 'text', text: `取不到播放信息：${v.error}` }],
      },
      async execute(args = {}) {
        try {
          const c = jf();
          const id = encodeURIComponent(String(args.itemId || ''));
          const maxBitrate = Number(args.maxBitrate) || 400000;
          const info = await c.post(`/Items/${id}/PlaybackInfo`, {
            UserId: c.userId || undefined,
            MaxStreamingBitrate: maxBitrate,
          });
          const src = (info?.MediaSources || [])[0] || {};
          const msId = String(src.Id || '');
          const ticks = src.RunTimeTicks || 0;

          const common = {
            MediaSourceId: msId,
            DeviceId: cfg.deviceId,
            api_key: c.token,
          };
          const directPath =
            `/videos/${encodeURIComponent(String(args.itemId || ''))}/stream?` +
            new URLSearchParams({ ...common, static: 'true' }).toString();

          const transcode = {
            ...common,
            videoCodec: 'h264',
            audioCodec: 'aac',
            container: 'mp4',
            static: 'false',
            videoBitrate: String(maxBitrate),
            audioBitrate: '64000',
          };
          if (args.maxHeight) {
            const h = Math.max(120, Math.min(2160, Number(args.maxHeight)));
            transcode.maxHeight = String(h);
            transcode.maxWidth = String(Math.round((h * 16) / 9));
          }
          const streamPath =
            `/videos/${encodeURIComponent(String(args.itemId || ''))}/stream.mp4?` +
            new URLSearchParams(transcode).toString();

          return {
            ok: true,
            mediaSourceId: msId,
            container: String(src.Container || ''),
            width: Number(src.Width || 0) || 0,
            height: Number(src.Height || 0) || 0,
            runtimeMin: ticks ? Math.round(ticks / 600000000) : 0,
            directPath,
            streamPath,
            streamUrl: c.baseUrl + streamPath,
            note: 'streamUrl 里带 api_key，等于短期凭证：别往外发，也别贴到群里。',
          };
        } catch (err) {
          return {
            ok: false,
            mediaSourceId: '',
            container: '',
            width: 0,
            height: 0,
            runtimeMin: 0,
            directPath: '',
            streamPath: '',
            streamUrl: '',
            hint: '',
            error: errText(err),
          };
        }
      },
    }),
  );

  // ── 6. 收藏 / 已看 ──────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'jellyfin_mark',
      description: '把条目标成收藏/取消收藏、或标记已看/未看。要动账号状态时用。',
      parameters: {
        itemId: { type: 'string', required: true, description: '条目 id' },
        action: {
          type: 'string',
          required: true,
          description: 'favorite 收藏 / unfavorite 取消收藏 / played 标记已看 / unplayed 标记未看',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            itemId: { type: 'string' },
            action: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_a, v) =>
          v.ok
            ? [{ type: 'text', text: `已把 ${v.itemId.slice(0, 8)}… 标记为 ${v.action}。` }]
            : [{ type: 'text', text: `标记失败：${v.error}` }],
      },
      async execute(args = {}) {
        const id = encodeURIComponent(String(args.itemId || ''));
        const action = String(args.action || '');
        try {
          const c = jf();
          const uid = c.userId || undefined;
          if (action === 'favorite') await c.post(`/UserFavoriteItems/${id}`, {}, { userId: uid });
          else if (action === 'unfavorite') await c.del(`/UserFavoriteItems/${id}`, { userId: uid });
          else if (action === 'played') await c.post(`/UserPlayedItems/${id}`, {}, { userId: uid });
          else if (action === 'unplayed') await c.del(`/UserPlayedItems/${id}`, { userId: uid });
          else return { ok: false, itemId: String(args.itemId || ''), action, error: 'action 只能是 favorite/unfavorite/played/unplayed' };
          return { ok: true, itemId: String(args.itemId || ''), action };
        } catch (err) {
          return { ok: false, itemId: String(args.itemId || ''), action, error: errText(err) };
        }
      },
    }),
  );

  ctx.logger?.info?.('[dsh-jellyfin] 已注册 6 个工具，目标 %s', cfg.baseUrl);
}
