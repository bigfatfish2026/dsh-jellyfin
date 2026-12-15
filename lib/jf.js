/**
 * Jellyfin API 客户端（只用普通用户权限的接口）
 *
 * 认证：POST /Users/AuthenticateByName，拿到 AccessToken 后所有请求带
 *   Authorization: MediaBrowser Token="<token>"
 * 踩过的坑：认证头里塞 DeviceId / Client 等字段会被服务端判成格式错误（400），
 * 只有单个 Token="..." 时最稳；登录时 DeviceId 要走 body。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DEVICE_ID = '7f3a1c2e-0000-4000-8000-00000000c0de';

/**
 * 凭据从 ~/.dsh/credentials/jellyfin.env 读（KEY=VALUE，0600），键名 JELLYFIN_USERNAME / JELLYFIN_PASSWORD。
 * 也兼容老的两行文件「第一行用户名、第二行密码」。仓库里的 patch 不留明文。
 *
 * 家目录可注入：cfg.homeDir 给了就用它拼 .dsh/credentials/jellyfin.env，没给才用 os.homedir()。
 * 生产配置里不带 homeDir，路径与以前完全一样；测试靠它把回落指到临时空目录，不受真 HOME 有没有凭据影响。
 */
function readCredentialFile(file, userKey = 'JELLYFIN_USERNAME', passKey = 'JELLYFIN_PASSWORD') {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  const pick = (k) => {
    const m = raw.match(new RegExp('^' + k + '=(.*)$', 'm'));
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
  };
  const username = pick(userKey);
  const password = pick(passKey);
  if (username && password) return { username, password };
  const lines = raw.split(/\r?\n/).map((x) => x.trim()).filter((x) => x !== '');
  if (lines.length >= 2) return { username: lines[0], password: lines[1] };
  return {};
}

function loadCredential(cfg) {
  if (cfg.username && cfg.password) return { username: cfg.username, password: cfg.password };
  const fallback = path.join(cfg.homeDir || os.homedir(), '.dsh', 'credentials', 'jellyfin.env');
  const wanted = cfg.credentialFile || fallback;
  const keys = [cfg.usernameKey || 'JELLYFIN_USERNAME', cfg.passwordKey || 'JELLYFIN_PASSWORD'];
  let cred = readCredentialFile(wanted, keys[0], keys[1]);
  if ((!cred.username || !cred.password) && wanted !== fallback) {
    cred = readCredentialFile(fallback, keys[0], keys[1]);
  }
  return { username: cred.username || cfg.username || '', password: cred.password || cfg.password || '' };
}

export class JellyfinError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'JellyfinError';
    this.status = status;
  }
}

export class JellyfinClient {
  constructor(cfg = {}) {
    this.baseUrl = String(cfg.baseUrl || 'https://jellyfin.example.com').replace(/\/+$/, '');
    const cred = loadCredential(cfg);
    this.username = cred.username || '';
    this.password = cred.password || '';
    this.apiKey = cfg.apiKey || '';
    this.deviceId = cfg.deviceId || DEFAULT_DEVICE_ID;
    this.timeoutMs = Number(cfg.timeoutMs || 10000);
    this.userId = '';
    this.#token = this.apiKey || '';
  }

  #token = '';

  async #fetchRaw(path, { method = 'GET', body, query, auth = true } = {}) {
    let url = this.baseUrl + path;
    if (query && Object.keys(query).length > 0) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === '') continue;
        qs.set(k, String(v));
      }
      const s = qs.toString();
      if (s) url += (url.includes('?') ? '&' : '?') + s;
    }

    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth) {
      if (this.#token) headers.Authorization = `MediaBrowser Token="${this.#token}"`;
      else headers.Authorization = `MediaBrowser Client="dsh-jellyfin", Device="raspberrypi", DeviceId="${this.deviceId}", Version="1.0.0"`;
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    let resp;
    try {
      resp = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ac.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = err?.name === 'AbortError' ? `请求超时（${this.timeoutMs}ms）` : `连不上 Jellyfin：${err?.message || err}`;
      throw new JellyfinError(msg, 0);
    }
    clearTimeout(timer);

    const text = await resp.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: resp.status, ok: resp.ok, data };
  }

  async login() {
    if (this.apiKey) {
      this.#token = this.apiKey;
      return;
    }
    if (!this.username || !this.password) {
      throw new JellyfinError('没配账号密码（username / password）', 0);
    }
    // 登录时 token 还是空的，auth 会走 "Client/Device/DeviceId/Version" 分支；
    // 实测这个头 + body 里的 DeviceId 一起给才会 200（只给 body 或只给头都 400）。
    const { status, ok, data } = await this.#fetchRaw('/Users/AuthenticateByName', {
      method: 'POST',
      body: { Username: this.username, Pw: this.password, DeviceId: this.deviceId },
    });
    if (!ok || !data?.AccessToken) {
      throw new JellyfinError(`登录失败（HTTP ${status}）`, status);
    }
    this.#token = data.AccessToken;
    this.userId = data.User?.Id || '';
  }

  async ensure() {
    if (!this.#token) await this.login();
    if (!this.userId) {
      const me = await this.get('/Users/Me');
      this.userId = me?.Id || '';
    }
  }

  async get(path, query) {
    await this.ensure();
    let r = await this.#fetchRaw(path, { query });
    if (r.status === 401 && !this.apiKey) {
      this.#token = '';
      await this.login();
      r = await this.#fetchRaw(path, { query });
    }
    if (!r.ok) throw new JellyfinError(`${path} 返回 HTTP ${r.status}`, r.status);
    return r.data;
  }

  async post(path, body, query) {
    await this.ensure();
    let r = await this.#fetchRaw(path, { method: 'POST', body: body ?? {}, query });
    if (r.status === 401 && !this.apiKey) {
      this.#token = '';
      await this.login();
      r = await this.#fetchRaw(path, { method: 'POST', body: body ?? {}, query });
    }
    if (!r.ok) throw new JellyfinError(`${path} 返回 HTTP ${r.status}`, r.status);
    return r.data;
  }

  async del(path, query) {
    await this.ensure();
    let r = await this.#fetchRaw(path, { method: 'DELETE', query });
    if (r.status === 401 && !this.apiKey) {
      this.#token = '';
      await this.login();
      r = await this.#fetchRaw(path, { method: 'DELETE', query });
    }
    if (!r.ok) throw new JellyfinError(`${path} 返回 HTTP ${r.status}`, r.status);
    return r.data;
  }

  get token() {
    return this.#token;
  }
}

/** 把 Jellyfin 的 BaseItemDto 压成给模型看的短摘要 */
export function itemSummary(i) {
  const ticks = i?.RunTimeTicks || 0;
  const out = {
    id: String(i?.Id || ''),
    name: String(i?.Name || ''),
    type: String(i?.Type || ''),
  };
  if (i?.ProductionYear) out.year = Number(i.ProductionYear);
  if (i?.SeriesName) out.series = String(i.SeriesName);
  if (i?.ParentIndexNumber != null && i.Type === 'Episode') {
    out.season = Number(i.ParentIndexNumber);
    out.episode = i.IndexNumber != null ? Number(i.IndexNumber) : null;
  }
  if (ticks) out.runtimeMin = Math.round(ticks / 600000000);
  if (i?.CommunityRating) out.rating = Number(i.CommunityRating);
  const pct = i?.UserData?.PlayedPercentage;
  if (typeof pct === 'number') out.playedPercent = Math.round(pct);
  if (i?.UserData?.Played) out.played = true;
  if (i?.UserData?.IsFavorite) out.favorite = true;
  // Series 上 ChildCount 只报季数（1），真集数在 RecursiveItemCount 里
  if (i?.RecursiveItemCount != null) out.childCount = Number(i.RecursiveItemCount);
  else if (i?.ChildCount != null) out.childCount = Number(i.ChildCount);
  return out;
}

export function viewsSummary(views) {
  return (views || []).map((v) => ({
    id: String(v.Id || ''),
    name: String(v.Name || ''),
    collectionType: v.CollectionType ? String(v.CollectionType) : null,
  }));
}
