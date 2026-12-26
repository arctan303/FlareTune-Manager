<p align="center">
  <img src="assets/flaretune-logo-rounded.svg" alt="FlareTune" width="88" height="88">
</p>

<h1 align="center">FlareTune Manager</h1>

<p align="center">
  <strong>重型管理留在本地，站点依然轻盈。</strong><br>
  为你的 FlareTune 实例打造的跨平台本地管理与运维工具，支持 Windows、macOS 与 Linux。
</p>

<p align="center">
  <a href="https://flaretune.arcinks.com/docs/manager/"><strong>使用文档</strong></a> ·
  <a href="https://flaretune.arcinks.com/">访问官网</a> ·
  <a href="https://github.com/arctan303/FlareTune">服务端主仓库</a> ·
  <a href="#快速开始">快速开始</a>
</p>

<p align="center">
  <a href="https://github.com/arctan303/FlareTune-Manager/releases"><img src="https://img.shields.io/github/v/release/arctan303/FlareTune-Manager?style=flat-square&color=111113" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/Node.js-22.18%2B%20%7C%2024.11%2B-339933?style=flat-square" alt="Node.js">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-111113?style=flat-square" alt="Platforms">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111113?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  简体中文 · <a href="README.en.md">English</a>
</p>

---

## 专为本地重型管理设计

- **方案 A 闭环一键升级向导。** 拉取官方 GitHub Releases 预构建包（自动校验 `.sha256`）或导入本地 `.tar.gz` 离线包，自动完成升级前全量绑定体检、强制导出 FTS5 兼容 D1 `.sql` 备份、无损搬迁 `v1.0.4` 老歌手写真至新版 R2 固定键、上传静态资源与 Worker/Wasm（完整保留 DO 与 Secrets）、携 L2 `SETUP_SECRET` 分步执行数据库迁移与健康验活，并在任一步异常时保留一键回滚至原 Worker 版本与本地备份路径。
- **三层凭据与脱离登录态运维通道。** 将 L1 管理员密码、L2 `SETUP_SECRET` 与 L3 Cloudflare API Token / R2 密钥安全保存在操作系统钥匙串中；即使线上实例处于 `503` / `upgrade_required` / `setup_required` / `recovery_required` 无法登录，也可通过「运维直连模式」直接进入备份、一键升级、回滚与存储巡检面板。
- **多源曲库治理与歌词批处理。** 在本机面板统一管理本地、YouTube Music、酷狗音乐等曲目（支持已入库外部曲目编辑歌手与专辑）、歌手、总歌手合并与固定写真维护、本地音频/封面替换、内置试听、歌词工作台、批量刮词与翻译，以及 CSV/JSON 导出。
- **本地批量入库与响度补算。** 扫描本地文件夹、自动查重并在入库前批量编辑标签；配合本机 FFmpeg 计算 EBU R128 响度，100 MB 以内经 Worker 上传，更大文件配置 R2 密钥后自动直传。
- **独立本机 AI 批处理。** 可在本机配置 OpenAI 兼容接口、Gemini 或 Ollama，绕开 Worker 执行时长限制，承担大曲库自动语种打标与批量歌词翻译，也支持按需调用实例 AI。
- **备份、回滚与存储巡检。** 导出兼容 FTS5 且可直接恢复的 D1 `.sql` 本机备份、查看并一键回滚 Worker 历史版本，以及 D1/R2 存储一致性巡检、多源缺失封面恢复与孤儿文件清理。

## 快速开始

需要 Node.js `^22.18.0` 或 `>=24.11.0`；如需本地计算响度，请安装 [FFmpeg](https://ffmpeg.org/) 并加入 `PATH`（或通过 `FLARETUNE_FFMPEG` 指定路径）。

默认仅监听 `127.0.0.1` 并自动打开浏览器，界面与命令行自动跟随系统语言（支持简体中文 / English）：

```bash
# 随时运行最新版（推荐）
npx flaretune-manager@latest
```

如需长期使用，可全局安装并随时一键更新：

```bash
npm install -g flaretune-manager
flaretune-manager

# 后续检查并更新到最新版
flaretune-manager update
```

> **无法访问 npm 时的离线兜底**：也可前往 [Releases 页面](https://github.com/arctan303/FlareTune-Manager/releases) 下载预打包压缩包（`.tar.gz` / `.zip`，已内置全部生产依赖），解压后运行 `node cli.mjs start`。实例档案、本地备份与系统钥匙串中的密钥与程序目录分离，更新或替换目录时会自动保留。

### 常用 CLI 命令

默认交互式隐藏输入，也支持 `--stdin` 管道读入，避免明文密钥残留在终端历史中：

```bash
flaretune-manager update
flaretune-manager profile list
flaretune-manager secret set <实例名或ID> --password [--stdin]
flaretune-manager secret set <实例名或ID> --setup-secret [--stdin]
flaretune-manager secret clear <实例名或ID> --password | --setup-secret
flaretune-manager cf list
flaretune-manager cf set <CF档案名或ID> --api-token | --r2-access-key | --r2-secret-key [--stdin]
```

> 完整的 Cloudflare API Token 权限配置、三层凭据说明、一键升级操作步骤与安全模型，请参阅官网文档 [FlareTune Manager 指南](https://flaretune.arcinks.com/docs/manager/)。

## 本地开发与打包

```bash
npm install
npm run dev          # 启动本地服务（不自动打开浏览器）
npm test             # 运行全部测试
npm run pack:release # 生成跨平台 .tar.gz / .zip / .sha256 发布包到 output/
```

## 参与与许可

[使用文档](https://flaretune.arcinks.com/docs/manager/) · [官网](https://flaretune.arcinks.com/) · [服务端主仓库](https://github.com/arctan303/FlareTune) · [Android 客户端](https://github.com/arctan303/FlareTune-Client) · [问题反馈](https://github.com/arctan303/FlareTune-Manager/issues)

`main` 是唯一长期分支，欢迎通过临时分支提交 Pull Request。

原创代码和文档采用 [MIT](LICENSE) 协议。品牌图标见主仓库 [素材许可](https://github.com/arctan303/FlareTune/blob/main/ASSETS.md)。
