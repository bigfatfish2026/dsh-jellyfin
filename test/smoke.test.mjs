import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { itemSummary, viewsSummary, JellyfinClient } from '../lib/jf.js';

test('itemSummary 压出基本信息', () => {
  const s = itemSummary({
    Id: 'abc',
    Name: '某集的标题',
    Type: 'Episode',
    SeriesName: '某部剧',
    ParentIndexNumber: 2,
    IndexNumber: 7,
    RunTimeTicks: 14400000000,
    CommunityRating: 8.1,
    ProductionYear: 2026,
    UserData: { PlayedPercentage: 42.4, Played: false },
  });
  assert.equal(s.id, 'abc');
  assert.equal(s.season, 2);
  assert.equal(s.episode, 7);
  assert.equal(s.runtimeMin, 24);
  assert.equal(s.playedPercent, 42);
  assert.equal(s.series, '某部剧');
});

test('viewsSummary 保留 collectionType 为空的情况', () => {
  const v = viewsSummary([{ Id: '1', Name: '番剧', CollectionType: 'tvshows' }, { Id: '2', Name: '节目' }]);
  assert.equal(v[0].collectionType, 'tvshows');
  assert.equal(v[1].collectionType, null);
});

test('没配账号密码时登录要有明确报错', async () => {
  // 家目录指到空的临时目录：不管本机 ~/.dsh/credentials/jellyfin.env 在不在，都走同一条分支
  const home = mkdtempSync(join(tmpdir(), 'jf-empty-home-'));
  try {
    const c = new JellyfinClient({ baseUrl: 'http://127.0.0.1:1', username: '', password: '', homeDir: home });
    await assert.rejects(() => c.login(), /没配账号密码/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('凭据从注入的家目录回落读取', () => {
  const home = mkdtempSync(join(tmpdir(), 'jf-cred-home-'));
  try {
    // 库里只放假值，不读也不依赖真凭据文件
    mkdirSync(join(home, '.dsh', 'credentials'), { recursive: true });
    writeFileSync(
      join(home, '.dsh', 'credentials', 'jellyfin.env'),
      'JELLYFIN_USERNAME=fileuser\nJELLYFIN_PASSWORD=filepass\n',
    );
    const c = new JellyfinClient({ username: '', password: '', homeDir: home });
    assert.equal(c.username, 'fileuser');
    assert.equal(c.password, 'filepass');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
