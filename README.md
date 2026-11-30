<h1 align="center">📺 cctvdl-web</h1>

<p align="center">把央视视频下载器装进浏览器 · Docker 一条命令启动 · 手机也能用</p>

<p align="center">
  <a href="https://github.com/hbxdss/cctvdl-web"><img src="https://img.shields.io/badge/GitHub-cctvdl--web-181717?logo=github" alt="GitHub"></a>
  <a href="https://gitee.com/hbxdss/cctvdl-web"><img src="https://img.shields.io/badge/Gitee-cctvdl--web-C71D23?logo=gitee" alt="Gitee"></a>
  <a href="https://hub.docker.com/r/hbxdss/cctvdl-web"><img src="https://img.shields.io/badge/Docker%20Hub-hbxdss%2Fcctvdl--web-2496ED?logo=docker" alt="Docker Hub"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Platform-Docker%20%7C%20Web%20%7C%20Mobile-green.svg" alt="Platform">
</p>

粘贴央视栏目、专辑或视频链接，挑选内容，加入队列，剩下的解析、分片下载、解密和合并全部在容器里完成。桌面浏览器、平板和手机打开同一个地址即可管理下载，视频直接落到挂载出来的宿主机目录。

> 本仓库是 [POI-WX/cctvdl](https://github.com/POI-WX/cctvdl) 的 **Docker / Web 分支**，保留上游桌面版全部源码，新增无头服务端、浏览器前端桥接和移动端适配。上游版权与 MIT 许可见 [LICENSE](LICENSE)。

<p align="center">
  <img src="docs/assets/home.png" width="820" alt="cctvdl-web 桌面端界面">
</p>

## 🐳 快速开始

### 方式一：Docker Compose（推荐）

```bash
git clone https://github.com/hbxdss/cctvdl-web.git
cd cctvdl-web
# Gitee 同步仓库：git clone https://gitee.com/hbxdss/cctvdl-web.git

mkdir -p downloads data
sudo chown -R 1000:1000 downloads data   # 容器内以 uid/gid 1000 运行

docker compose up -d --build
```

### 方式二：直接拉取镜像

```bash
mkdir -p downloads data
sudo chown -R 1000:1000 downloads data

docker run -d --name cctvdl-web \
  -p 8080:8080 \
  -v "$PWD/downloads:/downloads" \
  -v "$PWD/data:/data" \
  -e TZ=Asia/Shanghai \
  --restart unless-stopped \
  hbxdss/cctvdl-web:latest
```

打开 `http://localhost:8080`。手机与电脑在同一局域网时，访问 `http://<宿主机IP>:8080` 即可。

> 服务本身没有登录鉴权，**不要直接把 8080 暴露到公网**。需要远程访问时，请放在 Nginx / Caddy / 反向代理后面，加 Basic Auth 或接入自己的 SSO。

## 📱 手机端

界面按窗口宽度自适应，窄屏（≤768px）自动切换：

- 左侧导航收成底部标签栏，适配 iPhone 底部安全区
- 视频预览变成全屏浮层，左上角「返回列表」关闭，下载按钮吸底
- 设置页、下载队列、目录选择弹窗全部改为单列 / 上下排布
- 桌面端仍是原来的三栏布局，两者共用同一套代码

## ✨ 功能

**链接导入**

- 栏目链接：按月份浏览、搜索，下载本月或按起止月份批量下载
- 专辑链接：电视剧、纪录片、4K 节目整组选集导入
- 单个视频页、央视新闻分享页
- 支持 `cctv.com`、`cctv.cn`、`cntv.cn` 及其历史频道子域名，并校验真实域名边界
- 粘贴、拖放导入，可开启剪贴板提示

**下载**

- 清晰度可选：自动最高画质，或流畅至蓝光固定档位，缺档自动回退
- 最多 3 个任务并行；失败/取消可重试并复用已完成分片
- 重启后恢复未完成任务，下载历史避免重复下载
- 下载前显示清晰度、预计大小、磁盘剩余空间和保存位置
- 可按节目名分文件夹，完成后可自动打开保存位置
- 队列实时进度、排序、取消、重试

**界面**

- 深色模式、6 种主题色、封面大图预览
- 收藏与备份导入导出
- 桌面端系统托盘进度、更新红点、完成通知（Web 版以页面内提示代替）

## 📂 目录与数据

| 容器路径 | 内容 | 建议挂载 |
| --- | --- | --- |
| `/downloads` | 视频、封面，默认保存目录 | `./downloads` 或 NAS 目录 |
| `/data` | 配置、收藏、下载历史、断点续传状态、日志 | `./data` |

`/data` 中主要是 `config.json`、`cctvdl.log`、`cctvdl-failures.log`；备份 `config.json` 就能保留栏目列表和下载历史。

## ⚙️ 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | Web 服务监听端口 |
| `CCTVDL_HOST` | `0.0.0.0` | 监听地址 |
| `CCTVDL_DOWNLOAD_DIR` | `/downloads` | 视频根目录，也是目录选择器根 |
| `CCTVDL_CONFIG_DIR` | `/data` | 配置与日志目录 |
| `CCTVDL_FFMPEG_PATH` | `/usr/bin/ffmpeg` | 合并/解封装用的 ffmpeg |
| `TZ` | - | 建议 `Asia/Shanghai` |

一般只需要设置 `TZ`。完整说明见 [DOCKER.md](DOCKER.md)。

## 🧱 镜像结构

- 构建阶段：`node:22-bookworm`，`npm ci --ignore-scripts` 后执行 `npm run build:web-all`，产出 `out/web`（静态 SPA）和 `out/server/server.cjs`（单文件后端）
- 运行阶段：`node:22-bookworm-slim` + Debian `ffmpeg`、`ca-certificates`、`tini`、`curl`
- 默认以 `node` 用户（uid/gid 1000）运行，`tini` 负责回收解密/ffmpeg 子进程
- 内置 `HEALTHCHECK`，请求 `/api/health`
- 压缩后约 240 MB，解压约 690 MB（主要是 node 基础镜像和 ffmpeg）

## 🔌 接口

- `GET /api/health`：健康检查，返回版本、运行时长、目录
- `POST /api/rpc`：与桌面版 IPC 同名的方法调用，前端通过它完成全部操作
- `GET /api/events`：SSE 事件流，推送下载进度、队列变化等
- 静态资源：`/`

## 🛠️ 本地开发

需要 Node.js 22。

```bash
npm ci
npm run build:web-all     # 构建 Web 前端 + 服务端
npm run start:web         # 启动 Web 服务，默认 8080
```

桌面版仍可正常构建：

```bash
npm run build             # Electron 桌面安装包
```

测试：

```bash
npm run test
npm run typecheck
```

更细的接口、目录选择器、导入导出差异见 [DOCKER.md](DOCKER.md)。

## 📦 桌面版

需要 Windows / macOS / Linux 桌面客户端，请前往上游 [POI-WX/cctvdl Releases](https://github.com/POI-WX/cctvdl/releases)。

## 🙏 致谢

- [POI-WX/cctvdl](https://github.com/POI-WX/cctvdl) — 本项目上游，桌面版与全部下载逻辑
- [letr007/CCTVVideoDownloader](https://github.com/letr007/CCTVVideoDownloader) — 界面与接口参考
- [CharlesPikachu/videodl](https://github.com/CharlesPikachu/videodl) — 解密方案

## 📄 许可

源代码以 [MIT](LICENSE) 许可发布。镜像内第三方组件（如 ffmpeg）适用其各自许可。

## ⚠️ 免责声明

本项目为个人开源项目，与中央广播电视总台（CCTV）无任何隶属或授权关系。

本工具仅供技术研究与个人学习使用。所有节目内容版权归中央广播电视总台所有，请勿将下载内容用于商业目的或二次分发。使用本工具所产生的一切后果由使用者自行承担。
