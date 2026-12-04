# 简单主页模板

个人主页：静态单文件前端 + Node API 代理，无构建步骤，无 npm 依赖。

适合想快速搭一个个人主页、又不想折腾框架的人。

## 功能

| 模块 | 说明 |
|---|---|
| **灵动岛** | 顶部胶囊。收起=天气；展开=导航 + 天气详情。展开动画用 `grid-template-rows: 0fr→1fr`，宽高同曲线同时长 |
| **天气** | 小米天气（彩云）→ Open-Meteo 兜底。三种定位方式：精确定位 / IP 归属地 / 手动选城市，城市旁标注来源（📍GPS · 🌐IP · 📌手动） |
| **音乐播放器** | 右下角悬浮。播放 B 站收藏夹里的曲目，原生 `<audio>`。双击歌曲播放、可调音量（记忆）、切歌、进度拖动 |
| **B 站数据** | 粉丝数、关注数、最新投稿（懒加载 + 封面代理） |
| **壁纸** | Bing 每日 UHD，服务器代理 + 磁盘缓存 |
| **昼夜模式** | 跟随系统 / 手动，Material Design 3 玻璃参数 |
| **环形时钟** | 环形时间刻度，鼠标弹性跟随（触屏固定） |
| **交互保护** | 禁右键、禁选字（输入框例外） |

## 结构

```
simple-homepage/
├── web/
│   ├── index.html         前端（单文件：HTML + CSS + JS）
│   └── avatar.svg         头像占位图
├── api/
│   ├── server.js          Node API 代理（默认 127.0.0.1:8891）
│   └── wbi.js             B 站 wbi 签名
├── deploy/
│   ├── nginx-zhuye.conf   路由规则
│   └── zhuye-api.service  systemd 单元
├── deploy.ps1             Windows 一键部署脚本
├── deploy.env.example     部署配置示例
├── LICENSE
└── README.md
```

## 快速开始

### 1. 改名字

打开 `web/index.html`，搜索并替换这些占位符：

| 占位符 | 位置 | 改成 |
|---|---|---|
| `Your Name` | `<h1>`、个人卡片、页脚 | 你的名字 |
| `@yourname` | 个人卡片 | 你的账号 |
| `My Homepage` | `<title>` | 站点标题 |
| `A simple personal homepage.` | `<meta description>` | 站点描述 |
| `✨Your tagline here✨` | 首屏标语 | 你的签名 |
| `Writer · Musician` | 副标题 | 你的身份 |
| `作品一` / `作品二` | 作品列表 | 你的作品 |

### 2. 换头像

把 `web/avatar.jpg`（JPG 格式）放进 `web/` 目录，会自动覆盖占位 SVG。

### 3. 配置 B 站数据（可选）

在 systemd 里设置环境变量：

```ini
Environment=BILI_UID=你的B站UID
Environment=MUSIC_FID=你的收藏夹ID
```

不配置则对应模块不显示数据。

### 4. 部署

```powershell
# 复制 deploy.env.example 为 deploy.env，填入服务器信息
.\deploy.ps1
```

手动部署见下方「部署」章节。

## API 接口

全部经 `/zhuye/api/*` 转发，服务端严格白名单。

| 路径 | 说明 | 缓存 |
|---|---|---|
| `/api/weather` | 天气（小米 → Open-Meteo） | 15 分钟 |
| `/api/weather/locate` | IP 归属地 | 60 分钟 |
| `/api/wallpaper` | Bing 壁纸图 | 7 天（磁盘） |
| `/api/bili/card` | 粉丝/关注/签名 | 10 分钟 |
| `/api/bili/videos` | 投稿列表（wbi 签名） | 30 分钟 |
| `/api/bili/cover` | 封面图代理（限 hdslb 域名） | 7 天 |
| `/api/music/playlist` | B 站收藏夹列表 | 30 分钟 |
| `/api/music/stream` | 音频流代理（必须带 Range 头） | URL 2 分钟 |
| `/api/health` | 健康检查 | — |

**限流**：每 IP 每分钟 60 次；B 站请求全局节流 1.2 秒/次；全局并发 60；音频流并发 6。

## 部署

```bash
# 1. 前端
scp web/index.html web/avatar.svg root@your-server:/var/www/homepage/

# 2. API
scp api/server.js root@your-server:/opt/homepage-api/
scp deploy/zhuye-api.service root@your-server:/etc/systemd/system/
systemctl daemon-reload && systemctl enable --now zhuye-api

# 3. nginx：把 deploy/nginx-zhuye.conf 合入站点配置后重载
nginx -t && nginx -s reload
```

## 配置项

### B 站 Cookie

收藏夹若是私密的，需要服务端 Cookie 才能读取。路径由环境变量 `BILI_COOKIE` 控制（默认 `/opt/homepage-api/.bili-cookie`）：

```
SESSDATA=...; bili_jct=...; DedeUserID=...; buvid3=...
```

文件权限设为 `600`，属主为运行服务的用户。

### 允许跨域

默认不发送通配 CORS。需要别站调用时设置：

```ini
Environment=CORS_ORIGINS=https://your-site.com,https://other.com
```

### 天气源

默认用 **Open-Meteo**（免费、无需密钥、全球可用）。

小米天气（彩云数据）作为可选源，`appKey`/`sign` 来自小米客户端的公开协议。想启用需要自行抓取并设置：

```ini
Environment=MI_APPKEY=...
Environment=MI_SIGN=...
```

不设置则自动跳过小米源，只用 Open-Meteo。

## 换音乐源

默认从 **B 站收藏夹**播放。如果不想用 B 站：

| 位置 | 作用 |
|---|---|
| `web/index.html` 的 `loadTracks()` | 拉取播放列表 |
| `web/index.html` 的 `playAt()` | 设置当前曲目并起播 |
| `/api/music/playlist` | 后端：返回曲目列表 |
| `/api/music/stream` | 后端：音频流（支持 Range） |

换成网易云、QQ 音乐等，只需替换这两个后端接口的实现，前端结构不用动。列表项需要提供 `{ bvid 或等价 id, title, up, cover, duration }` 五个字段。

> 本项目**不内置**第三方音乐平台的解析接口，因为那些服务随时可能失效，且涉及版权问题。

## 踩过的坑

### B 站音频流 567 / 403

B 站 CDN 自 2026-11 起要求请求**必须带 `Range` 头**，否则返回 567 或 403。

```javascript
fwdHeaders['Range'] = req.headers.range || 'bytes=0-';
```

且 B 站 CDN 有时返回 `video/mp4`，`<audio>` 会拒绝播放，必须改成 `audio/mp4`。

### `<audio>` 在隐藏容器里不加载

`<audio>` 元素若放在 `opacity:0` 的容器内，浏览器不会加载媒体。必须放在容器外。

### IP 定位必须由浏览器发起

服务器代理查 IP 永远得到服务器自己的出口 IP。必须让浏览器直连 `ipwho.is`。

### 灵动岛动画不同步

`max-height` 插值需要猜一个上限，猜大了会「先冲高再回落」。改用：

```css
.isle-expand{ display:grid; grid-template-rows:0fr }
#island.open .isle-expand{ grid-template-rows:1fr }
.isle-expand-inner{ min-height:0; overflow:hidden }
```

## 安全设计

- 服务以低权限用户运行，`ProtectSystem=strict`、`ProtectHome=true`、`MemoryMax` 限制内存
- B 站 Cookie 独立存放（权限 600，**不进仓库**）
- 日志脱敏（Cookie、签名参数替换为 `***`）
- 图片/封面代理逐跳校验重定向域名，限 12MB、限 3 跳
- 前端所有外部数据都过 `escapeHtml()` 或用 `textContent` 构建
- 全局并发 60、音频流并发 6、inflight 40，各缓存 Map 均有硬上限
- 上游请求 15 秒超时（覆盖响应体读取）
- nginx 层安全头：HSTS、X-Frame-Options、X-Content-Type-Options、Referrer-Policy、Permissions-Policy

## 可选：启用投稿列表

「最新投稿」模块需要 B 站 **wbi 签名**。本仓库**不包含**该实现——签名算法属于 B 站内部机制，且原有社区文档仓库（`bilibili-API-collect`）已于 2026-01 停止维护并关闭。

**没有 `api/wbi.js` 时：**

- 服务正常启动
- 粉丝数、收藏夹音乐、天气、壁纸全部可用
- **前端会自动隐藏「最新投稿」区块**（不显示错误提示）

**想启用投稿列表**，自行准备 `api/wbi.js`，导出两个函数：

```javascript
module.exports = {
  // 参数签名，返回 { query: '已排序并编码的查询串', w_rid: 'md5 签名' }
  encWbi(params, imgKey, subKey) { /* ... */ },

  // 从 https://.../7cd08494...png 中提取文件名部分
  keyFromUrl(url) { /* ... */ },
};
```

放进 `api/` 目录后重启服务即可。

> 本仓库不提供、不分发该算法的实现。使用者需自行确认合规性。

## 代码来源与致谢

| 内容 | 来源 | 许可 |
|---|---|---|
| **环形时钟** | [ZGQ Inc. 导航页](https://domain.zgqinc.gq/) | All rights reserved，见下 |
| **玻璃质感参数** | 实测参考 | — |
| **B 站音频 Range 方案** | [BiliSum PR#38](https://github.com/Jntmkk/BiliSum/pull/38) 等社区讨论 | — |

### 关于环形时钟

本项目的环形时钟在**视觉设计与数据结构**上参考了 [ZGQ Inc. 导航页](https://domain.zgqinc.gq/)（版权声明为 `All rights reserved`，未开源）。

具体一致的要素：

- 表盘数字排列 `3 4 5 6 7 8 9 10 11 12 1 2`
- 日期环绕格式 `•YYYY年•M月•D日•周X`
- 时/分/秒用字符点阵（3 / 4 / 5 个点）
- 字符随鼠标弹性偏移的交互

实现代码为独立重写（IIFE 作用域、触屏检测、缓动系数重新设计），未复制其源码。原作者如认为不妥，请联系删除。

## 免责声明

1. **B 站数据与音频**：通过公开接口读取，与哔哩哔哩官方无关。音频仅供个人播放，不得二次分发或商用。
2. **Cookie 使用**：Cookie 等同账号凭据，请勿泄露或提交到仓库。泄露风险由使用者自负。
3. **天气与位置数据**：来自第三方服务，仅供参考。
4. **图片版权**：壁纸与封面版权归原权利人，仅做展示代理。
5. **无担保**：本软件按「原样」提供，作者不对使用产生的任何损失负责。
6. **合规责任**：使用者应自行确保符合所在地区法律法规及第三方服务条款。

## 许可证

[MIT License](LICENSE) —— 可自由使用、修改、分发、商用（需保留版权声明）。

**例外**：环形时钟的视觉设计参考自他站，详见 [LICENSE](LICENSE) 的「第三方组件说明」。

### 欢迎注明来源（非强制）

MIT 不要求署名到项目层面，但如果你愿意，可以留一句：

```markdown
本页面基于 [Simple Homepage](https://github.com/Xiepenguin/simple-homepage) 构建
```

放在 README 或页脚都行。纯属礼貌请求，不署名也不违反许可证。
