# LibreTV 通用 API 转换适配器（Cloudflare Worker）

零依赖、单文件的 Cloudflare Worker 转换接口，用于把各种上游数据源统一转换为 LibreTV 原生支持的 **标准苹果 CMS v10 JSON** 格式，直接填入 LibreTV 的「设置 → 自定义API → +」即可使用。

## 功能特性

- **7 种适配器**：
  1. `maccms-json`：标准苹果 CMS JSON 清洗、修复 `//` 协议头、移除 HTML 标签、**自动将可直播 `.m3u8` / `.mp4` 线路排在第一位**（LibreTV 仅读取 `playSources[0]`）。
  2. `maccms-xml`：零依赖 CDATA 安全 XML 解析，自动解码 HTML/XML 实体并排序多 `<dd flag="...">` 线路。`type: "auto"` 可自动识别 XML/JSON。
  3. `json-map`：自定义非标 JSON 字段映射（支持点路径如 `data.items`、GET/POST 模板、多种剧集结构）。
  4. `aggregate`：多源并行聚合（`Promise.allSettled` 容错），自动给 `vod_id` 加安全前缀并在详情请求时准确路由回源站。
  5. `quark`：**夸克网盘会员直连**（零 NAS/VPS），只需填入 `QUARK_COOKIE` 即可搜索/浏览自己网盘里的视频与合集；开启 `QUARK_PANSOU_ENABLED=true` 后自动合并全网夸克 4K 分享资源并静默转存播放。
  6. `quark-pansou`：**全网夸克盘搜 + 自动静默转存**，配置 `QUARK_COOKIE` 后自动挂载到 `/s/quark-pansou`。聚合公开 Telegram 夸克 4K 频道（及可选 `PANSOU_URLS`），**点详情仅只读列出剧集、点播放时才静默转存到 `LibreTV缓存` 目录并自动清理旧缓存**（`X-LibreTV-Probe: 1` 探测请求跳过转存）。
  7. `alist` / `openlist`：AList / OpenList 网盘挂载服务适配（支持 `token` 或 `username`/`password` 自动登录、搜索失败回退列表过滤、转发 `data.header` 与 `Range`）。
  8. `emby` / `jellyfin`：Emby / Jellyfin 私有媒体库适配（支持电影与剧集、按季/集排序，服务端附带 `X-Emby-Token`，不向前端泄露 `apiKey`）。
- **LibreTV 协议 100% 兼容**：
  - 自动将含 `/`、`:`、`.` 或中文的 `vod_id` 编解码为安全的 Base64URL（`b64_...`），严格满足 LibreTV `/^[\w-]+$/` 校验。
  - 路由与可选令牌支持纯路径形式（`/t/<token>/api`、`/t/<token>/s/<sourceKey>`），避免拼接 `?ac=videolist` 时出现双问号冲突（同时也兼容误填双问号）。
- **可选签名播放反代 `/stream`**：
  - 当上游视频需要 `Referer` 或缺少 CORS 头时，开启 `PROXY_PLAY_URLS = "true"`（或单源 `proxyStream: true`）。
  - 自动重写 M3U8 中的相对分片与 `#EXT-X-KEY` / `#EXT-X-MAP` 地址为带 HMAC-SHA256 过期签名的 `/stream` 地址，支持 `Range` 拖动进度条，内置 SSRF 私网拦截与重定向校验。
- **边缘缓存**：基于 `caches.default` 缓存 API 响应（默认 300 秒，可设 `CACHE_TTL = "0"` 关闭或传 `&nocache=1` 跳过）。

---

## 部署方式

### 方式一：Cloudflare 网页控制台直接粘贴（最简单）

1. 登录 Cloudflare Dashboard → **Workers & Pages** → **Create** → **Create Worker**。
2. 将 [src/worker.js](./src/worker.js) 全文粘贴覆盖默认代码并点击 **Deploy**。
3. 进入 Worker 的 **Settings → Variables and Secrets** 添加环境变量（见下文）。

### 方式二：Wrangler CLI 部署

```bash
cd worker-adapter
npx wrangler deploy
# 推荐用 secret 设置敏感令牌（勿明文写进 wrangler.toml）
npx wrangler secret put AUTH_TOKEN
npx wrangler secret put STREAM_SECRET
```

> **⚠️ 重要提示（Cloudflare Pages 调 Workers Error 1042）**
> 如果你的 LibreTV 部署在 Cloudflare Pages 且与本 Worker 在**同一个 Cloudflare 账号**下，Pages Function 直接 `fetch()` 同账号的 `*.workers.dev` 地址可能触发 `Error 1042`。
> 建议给本 Worker **绑定一个自定义域名**（如 `adapter.yourdomain.com`），再将该域名填入 LibreTV。

---

## 环境变量说明

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `UPSTREAM_URL` | 单源必填 | - | 快速单源模式的上游地址，自动挂载到 `default` |
| `UPSTREAM_TYPE` | 否 | `auto` | `auto` / `maccms-json` / `maccms-xml` |
| `UPSTREAM_NAME` | 否 | `Default` | 单源显示名 |
| `UPSTREAM_REFERER` | 否 | - | 请求上游及 `/stream` 代理时附带的 `Referer` |
| `UPSTREAMS_JSON` | 多源/映射必填 | - | 多源配置 JSON 对象（详见下方示例） |
| `AUTH_TOKEN` | 否 | - | 开启访问令牌校验（通过 `/t/<AUTH_TOKEN>/...` 或 `X-Adapter-Token` 请求头传入） |
| `STREAM_SECRET` | 否 | 同 `AUTH_TOKEN` | `/stream` 代理 HMAC 签名密钥（建议单独配置固定随机串） |
| `QUARK_COOKIE` | 夸克直连必填 | - | 夸克网盘网页版 Cookie（设置后自动挂载到 `/s/quark`，无 `default` 时也挂到 `/api`） |
| `QUARK_ROOT_FID` | 否 | `0` | 夸克浏览根目录 `fid`（`0` 为网盘根目录） |
| `QUARK_PLAY_MODE` | 否 | `auto` | `auto`（4K/2K 转码 HLS 优先，失败自动回退原画）/ `hls` / `raw`（原画直链优先） |
| `QUARK_NAME` | 否 | `夸克网盘` | 夸克源显示名 |
| `QUARK_PANSOU_ENABLED` | 否 | `false` | 设为 `true` 时 `/s/quark` 搜索会自动合并全网夸克 4K 分享（独立入口 `/s/quark-pansou` 始终可用） |
| `QUARK_TG_CHANNELS` | 否 | 内置 7 个 4K 频道 | 自定义 Telegram 公开频道列表（逗号分隔） |
| `PANSOU_URLS` | 否 | - | 可选：自建 `fish2018/pansou` 的 `/api/search` 地址列表（逗号分隔） |
| `QUARK_CACHE_DIR` | 否 | `LibreTV缓存` | 夸克自动转存临时缓存目录名 |
| `QUARK_CACHE_MAX_ITEMS` | 否 | `15` | 缓存目录保留最近文件数，超出后异步移入回收站 |
| `ALIST_TOKEN` / `ALIST_PASSWORD` | 否 | - | 为 `UPSTREAMS_JSON` 中未单独填写的 `alist`/`openlist` 源注入凭据 |
| `EMBY_API_KEY` | 否 | - | 为 `UPSTREAMS_JSON` 中未单独填写的 `emby`/`jellyfin` 源注入 API Key |
| `PROXY_PLAY_URLS` | 否 | `false` | 设为 `true` 时全局将播放地址转为签名 `/stream` 反代地址 |
| `FILTER_ADULT` | 否 | `true` | 默认过滤「伦理片 / 理论片 / 福利 / 成人」等敏感分类；可在请求中通过 `?filterAdult=0`、`?yellowFilter=false` 或 `/raw/...` 路由覆盖 |
| `LOCK_FILTER_ADULT` | 否 | `false` | 设为 `true` 后强制锁定过滤，忽略任何关闭请求 |
| `CACHE_TTL` | 否 | `300` | 边缘缓存秒数（`0`–`3600`） |
| `TIMEOUT_MS` | 否 | `3800` | 上游请求超时毫秒数（建议 `< 4500`，适配 LibreTV 边缘搜索超时） |

### 夸克网盘会员 1 分钟接入（推荐，无需 NAS）

1. 在浏览器登录 `https://pan.quark.cn`，按 `F12` → **Network**，刷新页面，点开任意 `clouddrive` 请求，复制请求头中的 `Cookie`。
2. 在 Worker 中以 Secret 方式配置：
   ```bash
   npx wrangler secret put AUTH_TOKEN
   npx wrangler secret put STREAM_SECRET
   npx wrangler secret put QUARK_COOKIE
   ```
   （或直接在 Cloudflare Dashboard → Worker → **Settings → Variables and Secrets** 添加 Secret。）
3. 填入 LibreTV「设置 → 自定义API → +」：
   - **API 名称**：`夸克网盘`
   - **API 地址**：`https://adapter.yourdomain.com/t/你的令牌/s/quark`
   - **detail 地址**：留空！

> **提示**：夸克网页转码流（`QUARK_PLAY_MODE=auto` 默认）浏览器兼容性最好且支持会员 `4K/2K/超清`；如需看未转码的 MKV/HEVC 原画文件，可设 `QUARK_PLAY_MODE=raw` 或直接用 PotPlayer/MPV/IINA 打开直链。

### `UPSTREAMS_JSON` 配置示例

```json
{
  "xml1": {
    "name": "XML源",
    "type": "maccms-xml",
    "url": "https://example.com/api.php/provide/vod/from/m3u8/at/xml/"
  },
  "pan": {
    "name": "OpenList夸克",
    "type": "openlist",
    "url": "https://pan.example.com",
    "rootPath": "/夸克",
    "username": "admin"
  },
  "emby1": {
    "name": "Emby媒体库",
    "type": "emby",
    "url": "https://emby.example.com",
    "playMode": "direct"
  },
  "custom1": {
    "name": "非标JSON源",
    "type": "json-map",
    "searchUrl": "https://api.example.com/search?q={wd}&page={pg}",
    "detailUrl": "https://api.example.com/detail/{id}",
    "listPath": "data.items",
    "detailPath": "data",
    "pagecountPath": "meta.pages",
    "totalPath": "meta.total",
    "referer": "https://example.com/",
    "proxyStream": true,
    "fields": {
      "id": "id",
      "name": "title",
      "sub": "alias",
      "pic": "cover",
      "year": "year",
      "type": "category",
      "remarks": "badge",
      "area": "region",
      "director": "director",
      "actor": "cast",
      "content": "summary",
      "episodesPath": "episodes",
      "episodeName": "label",
      "episodeUrl": "src"
    }
  },
  "mix": {
    "name": "多源聚合",
    "type": "aggregate",
    "sources": ["xml1", "custom1"]
  }
}
```

---

## 填入 LibreTV 的「自定义API → +」

- **API 名称**：任意名称（如 `我的转换源`）
- **API 地址**（不要带 `?` 参数，不要带末尾 `/`）：
  - 未设 `AUTH_TOKEN`：
    - 默认单源：`https://adapter.yourdomain.com/api`
    - 指定多源：`https://adapter.yourdomain.com/s/mix`
  - 已设 `AUTH_TOKEN`（推荐）：
    - 默认单源：`https://adapter.yourdomain.com/t/你的令牌/api`
    - 指定多源：`https://adapter.yourdomain.com/t/你的令牌/s/mix`
- **detail 地址（可选）**：**务必留空！**（留空才会走标准 JSON 详情接口，否则 LibreTV 会按 HTML 网页抓取逻辑处理）

---

## 本地测试

```bash
cd worker-adapter
npm test
```
