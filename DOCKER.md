# cctvdl Web 版（Docker 部署）

把桌面版 cctvdl（Electron）改造成 **后端服务 + 网页界面**：视频解析、分片下载、解密、合并都在容器里跑，浏览器打开即可管理下载，视频落在挂载到宿主机的目录里。

## 快速开始

```bash
# 1) 准备数据目录（容器内以 uid/gid 1000 运行）
mkdir -p downloads data
sudo chown -R 1000:1000 downloads data   # 或者改成你的 uid/gid，见下文

# 2) 构建并启动
docker compose up -d --build

# 3) 浏览器打开
#    http://localhost:8080
```

只想用命令行：

```bash
docker build -t cctvdl-web .
docker run -d --name cctvdl-web -p 8080:8080 \
  -v "$PWD/downloads:/downloads" -v "$PWD/data:/data" \
  -e TZ=Asia/Shanghai --restart unless-stopped cctvdl-web
```

## 目录与数据

| 容器路径 | 内容 | 建议挂载 |
| --- | --- | --- |
| `/downloads` | 视频、封面（默认保存目录） | `./downloads` 或 NAS 目录 |
| `/data` | 配置、栏目/单视频收藏、下载历史、断点续传状态、日志 | `./data` |

`/data` 里主要是 `config.json`、`cctvdl.log`、`cctvdl-failures.log`，备份 `config.json` 即可保留栏目列表和下载历史。

## 目录权限

镜像默认用非 root 用户（uid/gid = 1000，即官方 node 镜像的 `node` 用户）运行，避免下载器以 root 往共享目录写文件：

```bash
sudo chown -R 1000:1000 ./downloads ./data
```

如果宿主机目录属于别的用户（比如 NAS 上的 `media` 用户 uid 1026），可在 `docker-compose.yml` 里指定：

```yaml
    user: "1026:1026"
```

或在 `docker run` 时加 `--user 1026:1026`。容器内的 `node` 用户没有家目录需求，改 uid 不影响运行。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口 |
| `CCTVDL_HOST` | `0.0.0.0` | 监听地址 |
| `CCTVDL_DOWNLOAD_DIR` | `/downloads` | 视频根目录，也是设置页里目录选择器的根 |
| `CCTVDL_CONFIG_DIR` | `/data` | 配置与日志目录 |
| `CCTVDL_FFMPEG_PATH` | `/usr/bin/ffmpeg` | 合并/解封装用的 ffmpeg |
| `TZ` | - | 建议 `Asia/Shanghai`，影响日志时间 |

一般只需要 `TZ`。

## 镜像结构与体积

- 构建阶段：`node:22-bookworm`，`npm ci` 后执行 `npm run build:web-all`，产出 `out/web`（前端静态资源）和 `out/server/server.cjs`（后端单文件 bundle，依赖已打包）。
- 运行阶段：`node:22-bookworm-slim` + Debian 的 `ffmpeg`、`ca-certificates`、`tini`、`curl`，不再携带 `node_modules`。
- 约 300 MB（主要来自 node 基础镜像和 ffmpeg）。

后端复用桌面版原有的央视接口解析、分片下载、WASM 解密与 ffmpeg 合并逻辑（`src/main/**`），因此下载行为与桌面版一致：断点续传、多线程分片、失败重试、按节目分文件夹、画质档位等。

## 手机 / 平板访问

网页按窗口宽度自适应：窄屏（≤768px）下左侧导航收成底部标签栏，点开视频后预览以全屏浮层展示（左上角「返回列表」关闭），设置页改为单列，目录选择弹窗改为上下两排按钮。直接用手机浏览器访问 `http://<宿主机IP>:8080` 即可，无需单独做移动端页面。

## 接口（便于二次集成）

- `GET /api/health`：健康检查，返回版本、运行时长、目录。
- `POST /api/rpc`，body `{"method": "...", "args": [...]}`：所有桌面版 IPC 名称（`browse-program`、`list-videos`、`start-download`、`get-settings`……），另有 `fs-list`、`fs-mkdir`、`server-info`。
- `GET /api/events`：SSE 事件流，与桌面版 IPC 频道同名（`download-progress`、`job-finished`、`batch-finished`、`batch-started`、`album-load-progress`、`new-content`）。

前端就是桌面版的 Vue 页面，`src/renderer/web/bridge.ts` 把 `window.cctvdlApi` 用 HTTP/SSE 实现了一遍，所以桌面端与 Web 端共用同一套 UI 和业务逻辑。

## 与桌面版的差异

- 没有系统托盘、系统通知、剪贴板监听（浏览器拿不到剪贴板），设置页对应开关保留但不生效。
- 「打开文件夹 / 定位文件」改为提示文件在服务器上的路径（文件请到宿主机挂载目录查看）。
- 导入/导出栏目、单视频备份改为浏览器文件选择/下载。
- 不做版本更新检查（网页刷新即最新）。
- 保存目录通过内置目录选择器在 `/downloads`、`/data` 下浏览和新建文件夹。

## 常见问题

**构建时 npm / 下载依赖很慢或失败**

```bash
docker build --build-arg NPM_REGISTRY=https://registry.npmmirror.com -t cctvdl-web .
```

用 compose 时把参数写进 `build.args`：

```yaml
    build:
      context: .
      args:
        NPM_REGISTRY: https://registry.npmmirror.com
```

**下载失败，日志里是 ffmpeg 相关错误**

容器内使用 Debian 的 ffmpeg。先确认：

```bash
docker exec cctvdl-web ffmpeg -version
docker exec cctvdl-web curl -I https://dh5ws01.v.cntv.cn
```

若容器所在网络无法访问央视 CDN，或出口 IP 被限制，请换网络/代理。

**磁盘写不进去 / 权限错误**

`downloads`、`data` 的属主必须是容器运行用户（默认 1000）。改 `user:` 或 `chown` 二者选一。

**想让外网访问**

不要直接把 8080 暴露到公网（服务本身没有鉴权）。放在 Nginx/Caddy 后面加 Basic Auth 或 SSO 更稳妥。

**ARM64（树莓派 / Apple Silicon）**

基础镜像和 apt 源都支持 arm64，`docker buildx build --platform linux/arm64` 即可；ffmpeg 用 apt 版本，不依赖 `ffmpeg-static` 的预编译包。

**更新版本**

```bash
git pull
docker compose up -d --build
```
`/data` 里的配置和断点续传状态会保留。
