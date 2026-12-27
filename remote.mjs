import { targetUrl } from './core.mjs';
import { pickLang } from './i18n.mjs';

export class RemoteInstanceError extends Error {
  constructor(message, { status = 0, code = 'REMOTE_ERROR', body = null } = {}) {
    super(message);
    this.upstreamStatus = status;
    this.code = code;
    this.body = body;
  }
}

function extractCookies(response) {
  if (typeof response.headers.getSetCookie === 'function') {
    return response.headers.getSetCookie();
  }
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

function formatNetworkError(err, lang = 'zh') {
  const t = (zh, en) => pickLang(lang, zh, en);
  const code = String(err?.cause?.code || err?.code || '').toUpperCase();
  const msg = String(err?.cause?.message || err?.message || '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /getaddrinfo|enotfound/iu.test(msg)) {
    return t('找不到该站点地址，请检查网址是否拼写正确。', 'Could not resolve this site address. Please check the URL.');
  }
  if (code === 'ECONNREFUSED' || /econnrefused/iu.test(msg)) {
    return t('无法连接到该服务器，请确认站点服务已启动且地址可访问。', 'Connection refused. Verify that the server is running and reachable.');
  }
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || err?.name === 'AbortError' || /timeout|timed out/iu.test(msg)) {
    return t('连接站点超时，请检查网络或代理设置后重试。', 'Connection timed out. Check your network or proxy settings and retry.');
  }
  if (/^CERT_|^ERR_TLS_|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE/iu.test(code) || /certificate|tls|ssl/iu.test(msg)) {
    return t('HTTPS 证书校验失败，请检查站点证书是否有效。', 'HTTPS certificate verification failed. Check that the site certificate is valid.');
  }
  return t('无法连接到该站点，请检查网址是否正确或网络是否通畅。', 'Unable to connect to this site. Check the URL and your network connection.');
}

export class RemoteInstance {
  constructor(baseUrl, fetchImpl = fetch, { lang = 'zh' } = {}) {
    this.base = targetUrl(baseUrl);
    this.fetch = fetchImpl;
    this.lang = lang;
    this.cookies = new Map();
    this.account = null;
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
  }

  captureCookies(response) {
    for (const raw of extractCookies(response)) {
      const [pair] = String(raw || '').split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const key = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!value || /max-age=0/iu.test(raw)) this.cookies.delete(key);
      else this.cookies.set(key, value);
    }
  }

  async request(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const isMutation = !['GET', 'HEAD'].includes(method);
    const headers = {
      Accept: 'application/json',
      ...(options.headers || {}),
    };
    const cookie = this.cookieHeader();
    if (cookie) headers.Cookie = cookie;
    if (isMutation) {
      headers.Origin = this.base;
      headers['X-Requested-With'] = 'FlareTune';
    }
    if (this.account?.accountId) {
      headers['X-FlareTune-Expected-Account'] = this.account.accountId;
    }
    let response;
    try {
      response = await this.fetch(`${this.base}${path}`, {
        ...options,
        method,
        headers,
        redirect: 'manual',
      });
    } catch (err) {
      if (err instanceof RemoteInstanceError) throw err;
      throw new RemoteInstanceError(formatNetworkError(err, options.lang || this.lang), { status: 0, code: 'NETWORK_ERROR' });
    }
    this.captureCookies(response);
    return response;
  }

  async json(path, options = {}) {
    const response = await this.request(path, options);
    const text = await response.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; }
    catch { /* non-JSON upstream error */ }
    if (!response.ok || parsed?.ok === false) {
      const errObj = parsed?.error && typeof parsed.error === 'object' ? parsed.error : null;
      const message = parsed?.message
        || errObj?.message
        || (typeof parsed?.error === 'string' ? parsed.error : '')
        || `远端实例返回 HTTP ${response.status}`;
      const code = errObj?.code
        || (typeof parsed?.error === 'string' ? parsed.error : '')
        || `HTTP_${response.status}`;
      throw new RemoteInstanceError(message, {
        status: response.status,
        code,
        body: parsed,
      });
    }
    return parsed?.data !== undefined ? parsed.data : parsed;
  }

  async status() {
    return this.json('/api/instance/status');
  }

  async health() {
    return this.json('/api/health');
  }

  async upgradeStatus(setupSecret) {
    const secret = String(setupSecret || '').trim();
    if (!secret) throw new RemoteInstanceError('请先配置该实例的 L2 SETUP_SECRET。', { status: 400, code: 'SETUP_SECRET_REQUIRED' });
    return this.json('/api/instance/upgrade/status', {
      method: 'GET',
      headers: { 'X-FlareTune-Setup-Secret': secret },
    });
  }

  async upgradeStep(setupSecret, { step } = {}) {
    const secret = String(setupSecret || '').trim();
    if (!secret) throw new RemoteInstanceError('请先配置该实例的 L2 SETUP_SECRET。', { status: 400, code: 'SETUP_SECRET_REQUIRED' });
    return this.json('/api/instance/upgrade/step', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FlareTune-Setup-Secret': secret,
      },
      body: JSON.stringify(step ? { step } : {}),
    });
  }

  async login(username, password) {
    const data = await this.json('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (data.mustChangePassword) {
      throw new RemoteInstanceError('该管理员账号需要先在实例网页完成强制改密。', { status: 403, code: 'MUST_CHANGE_PASSWORD' });
    }
    if (!data.authenticated || data.user?.role !== 'admin') {
      throw new RemoteInstanceError('需要管理员角色账号才能连接 FlareTune Manager。', { status: 403, code: 'FORBIDDEN' });
    }
    this.account = data.user;
    return this.account;
  }

  async refreshSession() {
    const data = await this.json('/api/auth/session');
    if (data.authenticated) {
      this.account = data.user || this.account;
    }
    return data;
  }

  async logout() {
    if (!this.account) return;
    await this.request('/api/auth/logout', { method: 'POST' }).catch(() => {});
    this.cookies.clear();
    this.account = null;
  }

  async listExtensions() {
    return this.json('/api/admin/extensions');
  }

  async listSources() {
    return this.json('/api/sources');
  }

  async listTracks({ source = 'all', q = '', cursor = '', limit = 50, includeTotal = true, missingLoudness = false } = {}) {
    const params = new URLSearchParams();
    if (missingLoudness) {
      params.set('missingLoudness', '1');
    } else if (source) {
      params.set('source', source);
    }
    if (q) params.set('q', q);
    if (cursor) params.set('cursor', cursor);
    if (limit) params.set('limit', String(limit));
    if (includeTotal) params.set('includeTotal', '1');
    return this.json(`/api/admin/catalog/tracks?${params.toString()}`);
  }

  async listAllTracks({ source = 'all', q = '', missingLoudness = false, maxPages = 100 } = {}) {
    const tracks = [];
    let cursor = '';
    let total = null;
    for (let page = 0; page < maxPages; page += 1) {
      const result = await this.listTracks({ source, q, cursor, limit: 100, includeTotal: page === 0, missingLoudness });
      if (page === 0 && typeof result.total === 'number') total = result.total;
      tracks.push(...(result.tracks || []));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return { tracks, total: total ?? tracks.length };
  }

  async getTrack(id) {
    return this.json(`/api/admin/catalog/tracks/${encodeURIComponent(id)}`);
  }

  async createLocalTrack(payload) {
    return this.json('/api/admin/catalog/tracks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async updateTrack(id, payload) {
    return this.json(`/api/admin/catalog/tracks/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async deleteTrack(id, payload = {}) {
    return this.json(`/api/admin/catalog/tracks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmDelete: true, expectedUpdatedAt: payload.expectedUpdatedAt }),
    });
  }

  async listArtists({ source = 'all', q = '', offset = 0, limit = 50 } = {}) {
    const params = new URLSearchParams({ source, offset: String(offset), limit: String(limit) });
    if (q) params.set('q', q);
    return this.json(`/api/admin/catalog/artists?${params.toString()}`);
  }

  async getArtist(id) {
    return this.json(`/api/admin/catalog/artists/${encodeURIComponent(id)}`);
  }

  async getArtistPublic(id) {
    return this.json(`/api/artists/${encodeURIComponent(id)}`);
  }

  async getArtistPhotoWorkspace(id) {
    return this.json(`/api/artists/${encodeURIComponent(id)}/photos`);
  }

  async resolveArtistPhotoRevision(id, expectedRevision) {
    if (Number.isSafeInteger(expectedRevision) && expectedRevision >= 0) {
      return expectedRevision;
    }
    const workspace = await this.getArtistPhotoWorkspace(id);
    if (workspace?.managed === false) {
      throw new RemoteInstanceError('该外源歌手尚未入库，无法固定写真。', { status: 404, code: 'ARTIST_NOT_MANAGED' });
    }
    if (!Number.isSafeInteger(workspace?.revision) || workspace.revision < 0) {
      throw new RemoteInstanceError('无法读取歌手写真版本信息。', { status: 502, code: 'INVALID_PHOTO_WORKSPACE' });
    }
    return workspace.revision;
  }

  async autoArtistPhoto(id, { expectedRevision } = {}) {
    const rev = await this.resolveArtistPhotoRevision(id, expectedRevision);
    return this.json(`/api/artists/${encodeURIComponent(id)}/photos/automatic`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: rev }),
    });
  }

  async uploadArtistPhoto(id, { contentType, length, body, expectedRevision }) {
    const rev = await this.resolveArtistPhotoRevision(id, expectedRevision);
    return this.json(`/api/artists/${encodeURIComponent(id)}/photos/upload?expectedRevision=${rev}`, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(length),
        'X-FlareTune-Media-Size': String(length),
      },
      body,
      duplex: 'half',
    });
  }

  async getAlbumPublic(id) {
    return this.json(`/api/albums/${encodeURIComponent(id)}`);
  }

  async getTrackPublic(id) {
    return this.json(`/api/tracks/${encodeURIComponent(id)}`);
  }

  async createArtist(payload) {
    return this.json('/api/admin/catalog/artists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async updateArtist(id, payload) {
    return this.json(`/api/admin/catalog/artists/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async listAlbums({ source = 'all', q = '', artistId = '', offset = 0, limit = 50 } = {}) {
    const params = new URLSearchParams({ source, offset: String(offset), limit: String(limit) });
    if (q) params.set('q', q);
    if (artistId) params.set('artistId', artistId);
    return this.json(`/api/admin/catalog/albums?${params.toString()}`);
  }

  async createAlbum(payload) {
    return this.json('/api/admin/catalog/albums', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async updateAlbum(id, payload) {
    return this.json(`/api/admin/catalog/albums/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async listArtistGroups() {
    return this.json('/api/artist-groups');
  }

  async findArtistGroupCandidates({ q = '', online = false } = {}) {
    const params = new URLSearchParams();
    if (String(q || '').trim()) params.set('q', String(q).trim());
    if (online) params.set('online', '1');
    const query = params.toString();
    return this.json(`/api/artist-groups/candidates${query ? `?${query}` : ''}`);
  }

  async createArtistGroup({ memberIds, name, aliases, expectedRevision }) {
    const ids = Array.isArray(memberIds) ? [...new Set(memberIds.filter(Boolean))] : [];
    if (ids.length < 2) {
      throw new RemoteInstanceError('新建总歌手至少需要选择 2 位成员。', { status: 400, code: 'INVALID_REQUEST' });
    }
    const payload = {
      memberIds: ids,
      expectedRevision,
      ...(name !== undefined && String(name).trim() ? { name: String(name).trim() } : {}),
      ...(aliases !== undefined ? { aliases } : {}),
    };
    return this.json('/api/artist-groups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async updateArtistGroup(groupId, { expectedRevision, name, aliases }) {
    const payload = {
      expectedRevision,
      ...(name !== undefined ? { name } : {}),
      ...(aliases !== undefined ? { aliases } : {}),
    };
    return this.json(`/api/artist-groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async addArtistGroupMember(groupId, { artistId, expectedRevision }) {
    return this.json(`/api/artist-groups/${encodeURIComponent(groupId)}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artistId, expectedRevision }),
    });
  }

  async removeArtistGroupMember(groupId, artistId, { expectedRevision }) {
    return this.json(`/api/artist-groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(artistId)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision }),
    });
  }

  async dissolveArtistGroup(groupId, { expectedRevision }) {
    return this.json(`/api/artist-groups/${encodeURIComponent(groupId)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision }),
    });
  }

  async updateTrackLoudness(id, { trackGainDb, trackPeak, expectedRecordingVersion }) {
    if (typeof expectedRecordingVersion !== 'string' || !expectedRecordingVersion.trim()) {
      throw new Error('更新响度缺少有效的 expectedRecordingVersion。');
    }
    return this.json(`/api/admin/catalog/tracks/${encodeURIComponent(id)}/loudness`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackGainDb, trackPeak, expectedRecordingVersion }),
    });
  }

  async listAiPlans() {
    return this.json('/api/admin/ai/plans');
  }

  async getAdminLyricsSettings() {
    return this.json('/api/admin/lyrics/settings');
  }

  async reconcileCatalog({ after = '', limit = 6, recoverSource = false } = {}) {
    return this.json('/api/admin/catalog/reconcile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ after, limit, recoverSource }),
    });
  }

  async uploadMediaWorker(kind, mediaId, extension, contentType, length, body, signal) {
    return this.json(`/api/admin/catalog/media/${kind}/${mediaId}.${extension}`, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(length),
        'X-FlareTune-Media-Size': String(length),
      },
      body,
      duplex: 'half',
      signal,
    });
  }

  async streamTrackMedia(id, range) {
    return this.request(`/media/tracks/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: {
        Accept: '*/*',
        ...(range ? { Range: range } : {}),
      },
    });
  }

  async fetchCover(path) {
    if (!String(path || '').startsWith('/media/')) {
      throw new RemoteInstanceError('封面路径无效。', { status: 400 });
    }
    return this.request(path, { method: 'GET', headers: { Accept: 'image/*,*/*' } });
  }

  async getLyricWorkspace(trackId) {
    return this.json(`/api/tracks/${encodeURIComponent(trackId)}/lyrics/workspace`);
  }

  async getLyricSources(trackId = '') {
    const q = trackId ? `?trackId=${encodeURIComponent(trackId)}` : '';
    return this.json(`/api/lyrics/sources${q}`);
  }

  async rescrapeTrackLyrics(trackId, body = {}) {
    return this.json(`/api/tracks/${encodeURIComponent(trackId)}/lyrics/rescrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async listLyricCandidates(trackId, { title, artist, source = 'all' } = {}) {
    const params = new URLSearchParams();
    if (title !== undefined && title !== null && String(title).trim()) params.set('title', String(title).trim());
    if (artist !== undefined && artist !== null && String(artist).trim()) params.set('artist', String(artist).trim());
    if (source && source !== 'all') params.set('source', String(source));
    const query = params.toString();
    return this.json(`/api/tracks/${encodeURIComponent(trackId)}/lyrics/candidates${query ? `?${query}` : ''}`);
  }

  async inspectLyricCandidates(trackId, body) {
    return this.json(`/api/tracks/${encodeURIComponent(trackId)}/lyrics/candidates/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async applyLyricCandidate(trackId, body) {
    return this.json(`/api/tracks/${encodeURIComponent(trackId)}/lyrics/candidates/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async previewTrackLyrics(trackId, body) {
    return this.json(`/api/tracks/${encodeURIComponent(trackId)}/lyrics/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async saveTrackLyrics(trackId, body) {
    return this.json(`/api/tracks/${encodeURIComponent(trackId)}/lyrics`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async translateTrackLyricsRemote(trackId, body = {}) {
    return this.json(`/api/tracks/${encodeURIComponent(trackId)}/lyrics/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
}
