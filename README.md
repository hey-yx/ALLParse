# ALLParse

**简体中文** | [English](README.en.md)

支持 9 个主流内容平台的无水印解析 API 与可视化管理台。默认返回直链（零中转带宽），纯 HTTP 通道，无浏览器依赖，单次解析通常 100–800ms（命中缓存毫秒级返回）。

> [!NOTE]
> 本项目仅做链接解析，不存储或转存任何媒体内容。请仅解析自己有权访问的内容，使用行为由使用者自行负责。

## 在线预览

- 管理台：https://hey-yx.com/allparse/
- API 基地址：https://hey-yx.com/allparse/api
- 演示账号：`admin` / `allparse-admin`（预览模式默认只读，可在测试台直接体验解析）

<p><img src="assets/ui-workbench.png" alt="解析工作台" width="32.5%" /><img src="assets/ui-metrics.png" alt="运行指标" width="32.5%" /><img src="assets/ui-status.png" alt="服务状态" width="32.5%" /></p>

## 支持平台

| 平台 | 支持内容 | 说明 |
|---|---|---|
| 抖音 | 视频、图集、实况照片 | 纯 HTTP（零签名接口 + HTTP 签名） |
| 小红书 | 笔记视频、图集原图 | 纯 HTTP，支持动态代理重试 |
| 快手 | 视频、图集 | 纯 HTTP（短链展开 + 分享页数据） |
| B 站 | 多 P 视频、DASH 音视频 | 纯 HTTP，默认经 `/media` 中转 |
| 微博 | 视频、图集 | 纯 HTTP（匿名接口 + 直链换算） |
| X / Twitter | 视频、GIF、图集 | 纯 HTTP（公开 syndication 接口） |
| YouTube | 视频、Shorts | 纯 API（innertube），经 `/media` 中转 |
| Instagram | Reels、Post、IGTV、图集 | 匿名 GraphQL + 纯 HTTP `embed` |
| TikTok | 无水印视频、图集、音乐 | 纯 HTTP 公开接口 |

## 快速开始

把下面这段提示词直接发给 AI 即可完成本地运行或 Docker 部署：

```text
请读取当前仓库的 package.json、docker-compose.yml 和 .env.example，帮我完成 ALLParse 的配置、启动与健康检查验证（本地用 Bun 运行，或通过 Docker Compose 部署到服务器）。
```

## 常用配置

完整环境变量见 [`.env.example`](.env.example)：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `7777` | 服务监听端口 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / `allparse-admin` | 管理台登录凭据 |
| `PREVIEW_MODE` | `false` | 预览模式（`true` 时默认只读，可用 `ADMIN_UNLOCK_PASSWORD` 解锁） |
| `REQUIRE_API_KEY` | 运行时开启 | 是否强制 `/parse` 校验 API Key（`false` 关闭） |
| `PROXY_SECRET` | 启动自动生成 | `/media` 签名密钥（`MEDIA_PROXY=off` 可关闭中转） |
| `PROXY_<PLATFORM>` / `HTTPS_PROXY` | 未配置 | 海外平台出站代理，支持逗号分隔多出口轮换 |

## 相关文档

- [`docs/调用案例.md`](docs/调用案例.md)：API 端点、签名算法与错误码说明
- [`docs/详解-原理与使用.md`](docs/详解-原理与使用.md)：风控、熔断策略与排错指南
- [`docs/开发者指南.md`](docs/开发者指南.md)：代码架构与平台插件开发规范

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=hey-yx/ALLParse&type=Date)](https://www.star-history.com/#hey-yx/ALLParse&Date)
