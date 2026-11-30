# cctvdl-web

央视视频下载器的 Docker / Web 版：在浏览器里粘贴栏目、专辑或视频链接，挑选内容后加入队列，解析、分片下载、解密与 ffmpeg 合并全部在容器内完成。

这是 [POI-WX/cctvdl](https://github.com/POI-WX/cctvdl) 的 Web 分支，下载行为与桌面版一致，并针对手机浏览器做了适配。源码与说明：[GitHub](https://github.com/hbxdss/cctvdl-web) ｜ [Gitee](https://gitee.com/hbxdss/cctvdl-web)。

## 启动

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

打开 <http://localhost:8080>；手机与电脑同一局域网时访问 `http://<宿主机IP>:8080`。

## 目录

| 容器路径 | 内容 |
| --- | --- |
| `/downloads` | 视频与封面，默认保存目录 |
| `/data` | 配置、收藏、下载历史、断点续传状态、日志 |

容器内以 `node` 用户（uid/gid 1000）运行，宿主机挂载目录需要该 uid 可写：

```bash
sudo chown -R 1000:1000 ./downloads ./data
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口 |
| `CCTVDL_HOST` | `0.0.0.0` | 监听地址 |
| `CCTVDL_DOWNLOAD_DIR` | `/downloads` | 视频根目录 |
| `CCTVDL_CONFIG_DIR` | `/data` | 配置与日志目录 |
| `CCTVDL_FFMPEG_PATH` | `/usr/bin/ffmpeg` | 合并用 ffmpeg |
| `TZ` | - | 建议 `Asia/Shanghai` |

## 特性

- 栏目按月份浏览、下载本月、跨月份批量下载
- 专辑整组选集、单个视频、新闻分享页导入
- 最高画质自动选择，或流畅至蓝光固定档位
- 最多 3 任务并行，失败重试复用分片，重启恢复未完成任务
- 下载历史、收藏、配置导入导出
- 深色模式与多主题色
- 窄屏自适应：底部标签栏、全屏视频预览、单列设置与队列

## 安全提示

服务没有登录鉴权，请不要直接把 `8080` 暴露到公网。远程访问请放在 Nginx / Caddy 后并加 Basic Auth 或 SSO。

## 许可与声明

MIT。项目与中央广播电视总台无隶属或授权关系；内容版权归央视所有，仅供技术研究与个人学习，请勿商用或二次分发。
