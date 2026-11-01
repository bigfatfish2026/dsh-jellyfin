# dsh-jellyfin

给 DeepSeek Harness 用的 Jellyfin 插件，**只走普通用户权限的接口**。

## 工具

| 工具 | 干什么 |
| --- | --- |
| `jellyfin_library` | 列出能看的库和各自条目数 |
| `jellyfin_items` | 查条目：按库列、关键词搜索、最近入库、按类型/状态筛 |
| `jellyfin_item` | 单条详情：简介、时长、评分、类型、演职员 |
| `jellyfin_episodes` | 一部剧的季和集，带集号与播放进度 |
| `jellyfin_playback` | 播放信息 + 原片直链 / 转码流地址 |
| `jellyfin_mark` | 收藏 / 取消收藏 / 标记已看 / 未看 |

## 权限边界（实测这台 12.2.0）

能用：`/UserViews`、`/Items`（含 Latest / Counts / Filters / Similar）、`/Shows/{id}/Seasons|Episodes`、
`/Shows/NextUp`、`/Users/{id}/Items/Resume`、`/Search/Hints`、`/Items/{id}/PlaybackInfo`、
`/videos/{id}/stream`、`/UserFavoriteItems/{id}`、`/UserPlayedItems/{id}`。

要管理员（一律 403，所以没做）：`/Library/Refresh`、`/Items/{id}/Refresh`、`/Library/MediaFolders`、
`/Library/VirtualFolders`、`/ScheduledTasks`、`/Devices`、`/Plugins`、用户管理。

## 认证的坑

- 登录 `POST /Users/AuthenticateByName`：认证头要带 `Client/Device/DeviceId/Version`，**body 里也要带 `DeviceId`**，缺一个就 400。
- 登录后所有请求只带 `Authorization: MediaBrowser Token="<token>"` 这一个字段；往里再塞 `Client=`、`DeviceId=` 会被服务端判成格式错误（400）。
- token 过期会自动重登一次。

## 配置

```yaml
- insert:
    - id: dsh-jellyfin
      name: 'dsh-jellyfin'
      config:
        baseUrl: https://jellyfin.cerallin.top
        username: 蓝色大肥鱼
        password: <密码>
        timeoutMs: 10000
```

`apiKey` 也支持：填了就不走用户名密码登录。

## 安全

`jellyfin_playback` 返回的 `streamUrl` 里带 `api_key`（等于 token），别外发、别贴群里。

## 凭据

放在 `~/.dsh/credentials/jellyfin.env`（目录 0700、文件 0600，KEY=VALUE），只此一份。
本插件用的键：`JELLYFIN_USERNAME` / `JELLYFIN_PASSWORD`。

插件配置里只写 `credentialFile` 指过去，仓库和 patch 都不留明文。
老的两行格式与纯文本令牌仍然兼容，配置指向的文件失效时回退到上面这份。

